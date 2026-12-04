//! Core owns user intent, durable transitions and completion. Host tools can propose but cannot authorize.
use crate::{Error, Result};
use piarc_protocol::goal::{
    GoalContract, GoalFinding, GoalMethod, GoalPhase, GoalStatus as Status, SessionGoal,
};
use piarc_store::{Store, goals::Write};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) fn invalid(reason: &str) -> Error {
    Error::InvalidArgument {
        field: "goal",
        reason: reason.into(),
    }
}
pub(crate) fn digest(bytes: &[u8]) -> String {
    piarc_checkpoint::to_hex(&piarc_checkpoint::hash_of(bytes))
}
pub(crate) fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
}
pub(crate) fn validate(c: &GoalContract) -> Result<()> {
    if c.objective.trim().is_empty()
        || c.objective.chars().count() > 4000
        || c.constraints.chars().count() > 4000
        || c.criteria.is_empty()
        || c.criteria.len() > 32
    {
        return Err(invalid("invalidContract"));
    }
    if !(1..=100).contains(&c.budget.turns)
        || !(1..=10_000_000).contains(&c.budget.tokens)
        || c.budget
            .max_cost_micros
            .is_some_and(|m| m == 0 || m > 1_000_000_000)
        || c.budget.media_credits > 100000
        || !(1..=1440).contains(&c.budget.minutes)
    {
        return Err(invalid("invalidBudget"));
    }
    let mut ids = std::collections::HashSet::new();
    for item in &c.criteria {
        if !valid_id(&item.id)
            || !ids.insert(&item.id)
            || item.text.trim().is_empty()
            || item.text.chars().count() > 240
            || item.target.len() > 1024
            || item.platform.len() > 64
        {
            return Err(invalid("invalidCriterion"));
        }
        if item.method == GoalMethod::NodeTest && !item.target.starts_with("node --test ") {
            return Err(invalid("expectedNodeTestCommand"));
        }
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    action: String,
    #[serde(default)]
    command_id: String,
    #[serde(default)]
    goal_id: String,
    version: Option<u32>,
    revision: Option<u32>,
    contract: Option<GoalContract>,
    #[serde(default)]
    criteria: Vec<String>,
    proposal_id: Option<String>,
}
pub(crate) fn set_state(g: &mut SessionGoal, status: Status, reason: &str, now: i64) {
    if let Some(start) = g.executing_since.take() {
        g.active_ms = g.active_ms.saturating_add(now.saturating_sub(start).max(0));
    }
    g.status = status;
    g.reason = reason.into();
    g.updated_at = now;
    g.version += 1;
    if status != Status::Active {
        g.turn_id = None;
    }
}
pub(crate) fn save(
    db: &mut Store,
    g: &SessionGoal,
    old: Option<u32>,
    cmd: Option<(&str, &str)>,
    revision: bool,
) -> Result<()> {
    match db.write_goal(old, g, cmd, revision)? {
        Write::Applied | Write::Replay => Ok(()),
        Write::Conflict => Err(invalid("staleGoal")),
    }
}
pub(crate) fn command(
    db: &mut Store,
    session: &str,
    workspace: &str,
    checkout: &str,
    input: &Value,
    now: i64,
) -> Result<Value> {
    let mut command: Command =
        serde_json::from_value(input.clone()).map_err(|_| invalid("invalidGoalCommand"))?;
    let current = db.session_goal(session)?;
    match command.action.as_str() {
        "get" => return Ok(json!(current)),
        "history" => return Ok(json!(db.goal_history(session)?)),
        _ => {}
    }
    if !valid_id(&command.command_id) {
        return Err(invalid("invalidCommandId"));
    }
    let stamp = digest(input.to_string().as_bytes());
    if let Some((saved, receipt)) = db.goal_command(session, &command.command_id)? {
        if saved != stamp {
            return Err(invalid("commandIdConflict"));
        }
        return Ok(receipt);
    }
    let command_id = command.command_id.clone();
    let key = Some((command_id.as_str(), stamp.as_str()));
    if command.action == "draft" {
        if current.is_some() {
            return Err(invalid("goalAlreadyBound"));
        }
        let contract = command.contract.ok_or_else(|| invalid("missingContract"))?;
        validate(&contract)?;
        let g = new_goal(session, workspace, checkout, contract, now)?;
        save(db, &g, None, key, true)?;
        return Ok(json!(g));
    }
    let mut g = current.ok_or_else(|| invalid("noGoal"))?;
    let same_contract =
        command.revision == Some(g.revision) && command.version.is_some_and(|v| v <= g.version);
    let interruptible = matches!(
        g.status,
        Status::Active | Status::AwaitingApproval | Status::AwaitingUserInput
    );
    let current_enough = Some(g.version) == command.version
        || same_contract && interruptible && matches!(command.action.as_str(), "pause" | "edit");
    if g.id != command.goal_id || !current_enough {
        return Err(invalid("staleGoal"));
    }
    let old = g.version;
    if command.action == "acceptProposal" {
        let p = g
            .proposal
            .take()
            .filter(|p| Some(&p.id) == command.proposal_id.as_ref() && p.revision == g.revision)
            .ok_or_else(|| invalid("staleGoalProposal"))?;
        command.action = p.action;
        command.contract = p.contract;
    }
    let action = command.action.as_str();
    let revising = action == "edit";
    apply(&mut g, command, workspace, checkout, now)?;
    save(db, &g, Some(old), key, revising)?;
    Ok(if g.status == Status::Archived {
        Value::Null
    } else {
        json!(g)
    })
}

pub(crate) fn admit(g: &mut SessionGoal, now: i64) -> Result<bool> {
    if g.status != Status::Active || g.turn_id.is_some() {
        return Ok(false);
    }
    if g.turns >= g.contract.budget.turns
        || g.tokens
            .saturating_add(g.reserved_tokens)
            .saturating_add(g.unconfirmed_tokens)
            >= g.contract.budget.tokens
        || g.requests >= 32
        || g.started_at
            .is_none_or(|t| now >= t + i64::from(g.contract.budget.minutes) * 60000)
    {
        set_state(g, Status::BudgetLimited, "budgetExhausted", now);
        return Ok(false);
    }
    if g.empty_turns >= 3 {
        set_state(g, Status::Blocked, "noProgress", now);
        return Ok(false);
    }
    g.phase = GoalPhase::Executing;
    g.turns += 1;
    g.turn_id = Some(format!("turn-{}", crate::sessions::new_session_id()?));
    g.executing_since = Some(now);
    g.updated_at = now;
    g.version += 1;
    Ok(true)
}

pub(crate) async fn from_tool(
    ctx: &crate::sessions::Ctx,
    workspace: &std::path::Path,
    p: piarc_protocol::goal::GoalToolParams,
) -> Result<Value> {
    let mut owner = p.session_id.clone();
    let mut seen = std::collections::HashSet::new();
    while let Some(parent) = ctx
        .tool_io
        .registered_parent(&owner)
        .ok_or_else(|| invalid("sessionUnavailable"))?
    {
        if p.tool != "GoalGet" || !seen.insert(owner) {
            return Err(invalid("interactiveParentRequired"));
        }
        owner = parent;
    }
    let goal = ctx.storage.run(move |db| db.session_goal(&owner)).await??;
    match p.tool.as_str() {
        "GoalGet" => Ok(json!({"goal":goal,"requiresConfirmation":false})),
        "GoalManage" => manage_proposal(ctx, workspace, p, goal).await,
        "GoalReport" => report(ctx, p, goal).await,
        _ => Err(invalid("unknownGoalTool")),
    }
}

pub(crate) async fn publish(ctx: &crate::sessions::Ctx, id: &str) -> Result<()> {
    ctx.events
        .send(crate::events::Event::from_json(
            crate::route::RouteKey::session(id)?,
            &json!({"method":"session/goalChanged","params":{"sessionId":id}}),
        )?)
        .await
}

pub(crate) async fn permit(
    ctx: &crate::sessions::Ctx,
    p: piarc_protocol::goal::GoalRequestParams,
) -> Result<bool> {
    use crate::usage::{PriceBook, Pricing, Tokens};
    if let Some(caller) = &p.caller
        && caller != &p.ticket.session_id
        && ctx.transcript_owner(&p.ticket.session_id, caller).await? != p.ticket.session_id
    {
        return Err(invalid("invalidGoalTicket"));
    }
    let user = ctx
        .tool_io
        .prediction_prices()
        .map_err(|e| invalid(&e.to_string()))?;
    ctx.storage
        .run(move |db| -> Result<bool> {
            let now = crate::storage::now_ms();
            if let Some(tool) = p.tool.as_deref() {
                return Ok(db.goal_tool_permit(
                    &p.ticket,
                    &p.request_id,
                    tool,
                    p.caller.as_ref().unwrap_or(&p.ticket.session_id),
                    now,
                )?);
            }
            let price = if p.used.is_some() {
                db.goal_price(&p.ticket.goal_id, &p.request_id)?
            } else {
                let model = p
                    .model
                    .as_ref()
                    .ok_or_else(|| invalid("missingGoalModel"))?;
                PriceBook::new(&db.model_prices()?, user.as_ref())
                    .price(&model.provider, &model.id)
                    .0
                    .cloned()
            };
            let rate = price.as_ref().and_then(Pricing::of);
            let cost = if let Some(used) = p.used {
                let t = p.usage.as_ref().ok_or_else(|| invalid("missingUsage"))?;
                let sum = u64::from(t.input)
                    + u64::from(t.output)
                    + u64::from(t.cache_read)
                    + u64::from(t.cache_write);
                if sum != u64::from(used) {
                    return Err(invalid("invalidUsage"));
                }
                rate.as_ref().and_then(|r| {
                    u64::try_from(
                        r.request_pico(Tokens {
                            input: t.input.into(),
                            output: t.output.into(),
                            cache_read: t.cache_read.into(),
                            cache_write: t.cache_write.into(),
                            cache_write_1h: t.cache_write_1h.into(),
                        })
                        .div_ceil(1_000_000),
                    )
                    .ok()
                })
            } else {
                rate.as_ref().and_then(|r| {
                    (p.token_bound > 0)
                        .then(|| r.goal_upper_micros(p.token_bound))
                        .flatten()
                })
            };
            Ok(db.goal_request(&p, cost, price.as_ref(), now)?)
        })
        .await?
}

fn new_goal(
    session: &str,
    workspace: &str,
    checkout: &str,
    contract: GoalContract,
    now: i64,
) -> Result<SessionGoal> {
    Ok(SessionGoal {
        id: crate::sessions::new_session_id()?,
        session_id: session.into(),
        workspace: workspace.into(),
        checkout: checkout.into(),
        original_objective: contract.objective.clone(),
        contract,
        revision: 1,
        version: 1,
        status: Status::Draft,
        phase: GoalPhase::Preparing,
        reason: "draft".into(),
        findings: vec![],
        created_at: now,
        updated_at: now,
        started_at: None,
        turn_id: None,
        turns: 0,
        requests: 0,
        tokens: 0,
        reserved_tokens: 0,
        unconfirmed_tokens: 0,
        reported_detail: String::new(),
        estimated_cost_micros: 0,
        reserved_cost_micros: 0,
        unpriced_requests: 0,
        media_reserved_credits: 0,
        empty_turns: 0,
        tool_calls: 0,
        proposal: None,
        evaluations: 0,
        last_audit: None,
        progress_digest: String::new(),
        active_ms: 0,
        executing_since: None,
    })
}

fn revise(
    g: &mut SessionGoal,
    contract: Option<GoalContract>,
    checkout: &str,
    now: i64,
) -> Result<()> {
    let c = contract.ok_or_else(|| invalid("missingContract"))?;
    validate(&c)?;
    let was_draft = g.status == Status::Draft;
    g.revision += 1;
    // Machine observations are freshly read at the next evaluation. A human decision only survives an identical scope.
    g.findings.retain_mut(|f| {
        let unchanged = c.objective == g.contract.objective
            && c.constraints == g.contract.constraints
            && c.criteria
                .iter()
                .find(|i| i.id == f.criterion_id)
                .is_some_and(|i| g.contract.criteria.contains(i));
        if unchanged && f.source == "human" {
            f.applicable_revision = g.revision;
        }
        unchanged
    });
    g.proposal = None;
    if g.checkout != checkout {
        g.findings.clear();
        g.checkout = checkout.to_owned();
    }
    g.contract = c;
    g.empty_turns = 0;
    g.last_audit = None;
    set_state(
        g,
        if was_draft {
            Status::Draft
        } else {
            Status::Paused
        },
        "revised",
        now,
    );
    Ok(())
}

fn resume(g: &mut SessionGoal, checkout: &str, workspace: &str, now: i64) -> Result<()> {
    if g.reason == "branchChanged" {
        return Err(invalid("reconfirmRevision"));
    }
    if g.checkout != checkout || g.workspace != workspace {
        return Err(invalid("checkoutChanged"));
    }
    if g.reserved_tokens > 0 {
        return Err(invalid("unsettledRequest"));
    }
    if g.turns >= g.contract.budget.turns
        || g.tokens.saturating_add(g.unconfirmed_tokens) >= g.contract.budget.tokens
        || g.requests >= 32
    {
        return Err(invalid("budgetExhausted"));
    }
    if g.started_at
        .is_some_and(|t| now >= t + i64::from(g.contract.budget.minutes) * 60000)
    {
        return Err(invalid("deadlineReached"));
    }
    g.empty_turns = 0;
    g.turn_id = None;
    g.executing_since = None;
    g.phase = GoalPhase::Preparing;
    set_state(g, Status::Active, "resumed", now);
    Ok(())
}

fn apply(
    g: &mut SessionGoal,
    command: Command,
    workspace: &str,
    checkout: &str,
    now: i64,
) -> Result<()> {
    let action = command.action.as_str();
    match action {
        "acknowledgeUsage"
            if g.reserved_tokens > 0
                && matches!(
                    g.status,
                    Status::Interrupted | Status::Blocked | Status::BudgetLimited | Status::Paused
                ) =>
        {
            g.unconfirmed_tokens = g.unconfirmed_tokens.saturating_add(g.reserved_tokens);
            g.reserved_tokens = 0;
            set_state(g, Status::Paused, "uncertainAcknowledged", now);
        }
        "dismissProposal" => {
            g.proposal = None;
            g.version += 1;
            g.updated_at = now;
        }
        "edit" if g.status != Status::Cancelled => {
            revise(g, command.contract, checkout, now)?;
        }
        "start" if g.status == Status::Draft => {
            g.started_at = Some(now);
            g.phase = GoalPhase::Preparing;
            set_state(g, Status::Active, "started", now);
        }
        "resume"
            if matches!(
                g.status,
                Status::Paused
                    | Status::Blocked
                    | Status::Interrupted
                    | Status::BudgetLimited
                    | Status::AwaitingUserInput
            ) =>
        {
            resume(g, checkout, workspace, now)?;
        }
        "pause"
            if !matches!(
                g.status,
                Status::Cancelled | Status::Completed | Status::Draft
            ) =>
        {
            set_state(g, Status::Paused, "userPaused", now)
        }
        "cancel" if !matches!(g.status, Status::Cancelled | Status::Completed) => {
            set_state(g, Status::Cancelled, "cancelled", now)
        }
        "clear" => set_state(g, Status::Archived, "cleared", now),
        "review" if g.status == Status::AwaitingReview => {
            if command.criteria.is_empty() || command.criteria.len() > 32 {
                return Err(invalid("missingCriteria"));
            }
            for id in command.criteria {
                if !g
                    .contract
                    .criteria
                    .iter()
                    .any(|c| c.id == id && c.method == GoalMethod::Human)
                {
                    return Err(invalid("notHumanCriterion"));
                }
                g.findings.retain(|f| f.criterion_id != id);
                g.findings.push(GoalFinding {
                    criterion_id: id,
                    source: "human".into(),
                    acquired_revision: g.revision,
                    applicable_revision: g.revision,
                    evidence_ids: vec![command.command_id.clone()],
                    summary: String::new(),
                    at: now,
                });
            }
            g.phase = GoalPhase::Evaluating;
            set_state(g, Status::Active, "reviewReceived", now);
        }
        _ => return Err(invalid("invalidTransition")),
    }
    Ok(())
}

async fn manage_proposal(
    ctx: &crate::sessions::Ctx,
    workspace: &std::path::Path,
    p: piarc_protocol::goal::GoalToolParams,
    goal: Option<SessionGoal>,
) -> Result<Value> {
    // A model can only create a non-executing draft. All other control is a user proposal.
    let action = p
        .input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("invalidProposal"))?;
    if action != "draft" || goal.is_some() {
        return propose_change(ctx, &p, goal, action).await;
    }
    let contract = p
        .input
        .get("contract")
        .ok_or_else(|| invalid("missingContract"))?
        .clone();
    let input = json!({"action":"draft","contract":contract,"commandId":p.tool_call_id});
    let root = ctx
        .tool_io
        .scope(&p.session_id)
        .ok_or_else(|| invalid("sessionUnavailable"))?
        .root()
        .to_owned();
    let project = crate::sessions::path_text(workspace);
    let id = p.session_id.clone();
    let result = ctx
        .storage
        .run(move |db| {
            command(
                db,
                &id,
                &project,
                &crate::environment_identity::fingerprint(&root)?,
                &input,
                crate::storage::now_ms(),
            )
        })
        .await??;
    ctx.events
        .send(crate::events::Event::from_json(
            crate::route::RouteKey::session(&p.session_id)?,
            &json!({"method":"session/goalChanged","params":{"sessionId":p.session_id}}),
        )?)
        .await?;
    Ok(json!({"requiresConfirmation":true,"goal":result}))
}
async fn propose_change(
    ctx: &crate::sessions::Ctx,
    p: &piarc_protocol::goal::GoalToolParams,
    goal: Option<SessionGoal>,
    action: &str,
) -> Result<Value> {
    let mut g = goal.ok_or_else(|| invalid("noGoal"))?;
    if !matches!(action, "edit" | "pause" | "resume" | "cancel" | "clear") {
        return Err(invalid("invalidProposal"));
    }
    if p.input.get("goalId").and_then(Value::as_str) != Some(&g.id)
        || p.input.get("revision").and_then(Value::as_u64) != Some(u64::from(g.revision))
    {
        return Err(invalid("staleGoal"));
    }
    let contract = if action == "edit" {
        let c = revision_contract(&g.contract, &p.input)?;
        Some(c)
    } else {
        None
    };
    let old = g.version;
    g.proposal = Some(piarc_protocol::goal::GoalProposal {
        id: p.tool_call_id.clone(),
        revision: g.revision,
        action: action.into(),
        contract,
    });
    g.version += 1;
    g.updated_at = crate::storage::now_ms();
    let result = json!({"goal":g,"requiresConfirmation":true});
    ctx.storage
        .run(move |db| save(db, &g, Some(old), None, false))
        .await??;
    publish(ctx, &p.session_id).await?;
    Ok(result)
}

#[cfg(test)]
mod tests;

fn revision_contract(
    current: &GoalContract,
    input: &serde_json::Map<String, Value>,
) -> Result<GoalContract> {
    let raw = match (input.get("contract"), input.get("patch")) {
        (Some(full), None) => full.clone(),
        (None, Some(Value::Object(patch))) => {
            let mut result = json!(current);
            for (k, v) in patch {
                match k.as_str() {
                    "objective" | "constraints" => result[k] = v.clone(),
                    "budget" => {
                        for (field, val) in v.as_object().ok_or_else(|| invalid("invalidBudget"))? {
                            result["budget"][field] = val.clone();
                        }
                    }
                    "addCriteria" => {
                        let items = v.as_array().ok_or_else(|| invalid("invalidCriterion"))?;
                        result["criteria"]
                            .as_array_mut()
                            .ok_or_else(|| invalid("invalidContract"))?
                            .extend(items.iter().cloned());
                    }
                    _ => return Err(invalid("invalidContractPatch")),
                }
            }
            result
        }
        _ => return Err(invalid("missingContract")),
    };
    let c = serde_json::from_value(raw).map_err(|_| invalid("invalidContract"))?;
    validate(&c)?;
    Ok(c)
}

async fn report(
    ctx: &crate::sessions::Ctx,
    p: piarc_protocol::goal::GoalToolParams,
    goal: Option<SessionGoal>,
) -> Result<Value> {
    let mut g = goal.ok_or_else(|| invalid("noGoal"))?;
    if p.input.get("goalId").and_then(Value::as_str) != Some(&g.id)
        || p.input.get("revision").and_then(Value::as_u64) != Some(u64::from(g.revision))
    {
        return Err(invalid("staleGoal"));
    }
    if g.status != Status::Active {
        return Err(invalid("goalNotExecuting"));
    }
    let kind = match p.input.get("kind").and_then(Value::as_str) {
        Some("completion") => "completionProposed",
        Some("progress") => "progressReported",
        Some("blocker") => "goalBlocker",
        _ => return Err(invalid("invalidReport")),
    };
    let supplied: Vec<String> = serde_json::from_value(
        p.input
            .get("evidenceIds")
            .cloned()
            .unwrap_or_else(|| json!([])),
    )
    .map_err(|_| invalid("invalidEvidence"))?;
    if supplied.len() > 16 {
        return Err(invalid("invalidEvidence"));
    }
    let old = g.version;
    g.reported_detail = p
        .input
        .get("reason")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("invalidReport"))?
        .chars()
        .take(512)
        .collect();
    let now = crate::storage::now_ms();
    let stamp = digest(Value::Object(p.input).to_string().as_bytes());
    let session = p.session_id.clone();
    let result = ctx
        .storage
        .run(move |db| -> Result<Value> {
            if !db.goal_report_bound(&g, &p.tool_call_id)? {
                return Err(invalid("staleGoal"));
            }
            for id in supplied {
                if !db.goal_owns_observation(&session, &id)? {
                    return Err(invalid("invalidEvidence"));
                }
            }
            if kind == "goalBlocker" {
                set_state(&mut g, Status::Blocked, kind, now);
            } else {
                g.reason = kind.into();
                g.version += 1;
                g.updated_at = now;
            }
            save(
                db,
                &g,
                Some(old),
                Some((&format!("report:{}", p.tool_call_id), &stamp)),
                false,
            )?;
            Ok(json!({"goal":g,"requiresConfirmation":false}))
        })
        .await??;
    publish(ctx, &p.session_id).await?;
    Ok(result)
}
