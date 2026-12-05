//! A model can query its workspace or propose a mutation; only the trusted client consumes it.
use super::{ActiveRun, Command, Service, command, encode, invalid, new_session_id};
use crate::{error::Result, sessions::Ctx};
use piarc_protocol::{ErrorKind, ErrorObject, automation::AutomationAnswer};
use serde_json::{Map, Value, json};
use std::{path::Path, sync::PoisonError};

fn denied() -> ErrorObject {
    ErrorObject::new(
        ErrorKind::PermissionDenied,
        "Outside this automation's scope or budget",
        false,
    )
}
impl Service {
    pub(crate) fn gate(
        &self,
        ctx: &Ctx,
        session: &str,
        method: &str,
        params: &Map<String, Value>,
    ) -> std::result::Result<(), ErrorObject> {
        let mut guard = self.active.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(run) = guard
            .values_mut()
            .find(|r| r.engaged && r.session == session)
        else {
            return Ok(());
        };
        if run.cancel.is_cancelled()
            || (self.now)() > run.expires
            || ctx
                .storage
                .dirs()
                .managed()
                .snapshot()
                .managed
                .value
                .pointer("/automations/enabled")
                == Some(&Value::Bool(false))
        {
            return Err(denied());
        }
        if method == "policy/evaluate" {
            let tool = params
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let write = matches!(tool, "Write" | "Edit");
            if write
                && ctx
                    .storage
                    .dirs()
                    .managed()
                    .snapshot()
                    .managed
                    .value
                    .pointer("/automations/allowWorktreeEdits")
                    == Some(&Value::Bool(false))
            {
                return Err(denied());
            }
            let mcp = run
                .resources
                .mcp
                .iter()
                .any(|m| tool == format!("mcp__{}__{}", m.server, m.tool));
            if run.remaining == 0
                || !(matches!(tool, "Read" | "Glob" | "Grep" | "LS" | "AutomationManage")
                    || mcp
                    || write && run.write)
            {
                return Err(denied());
            }
            if !mcp {
                check_tool_path(ctx, session, params, tool, write)?;
            }
            run.remaining -= 1;
        }
        if matches!(
            method,
            "exec/run"
                | "exec/monitor"
                | "exec/background/kill"
                | "subagent/start"
                | "computer/run"
                | "environment/call"
                | "workspace/prepare"
                | "web/fetch"
                | "web/search"
                | "memory/apply"
                | "skills/publish"
        ) || method.starts_with("media/")
            || (!run.write && matches!(method, "fs/write" | "fs/mkdir"))
        {
            return Err(denied());
        }
        Ok(())
    }
}
fn check_tool_path(
    ctx: &Ctx,
    session: &str,
    params: &Map<String, Value>,
    tool: &str,
    write: bool,
) -> std::result::Result<(), ErrorObject> {
    if tool != "AutomationManage" {
        let input = params.get("input").ok_or_else(denied)?;
        let requested = input
            .get("file_path")
            .or_else(|| input.get("path"))
            .and_then(Value::as_str)
            .unwrap_or(".");
        let scope = ctx.tool_io.scope(session).ok_or_else(denied)?;
        let resolved = scope
            .check(
                requested,
                if write {
                    piarc_fs::Access::Write
                } else {
                    piarc_fs::Access::Read
                },
            )
            .map_err(|_| denied())?;
        if !resolved.starts_with(scope.root()) || params.contains_key("stagedInputBytes") {
            return Err(denied());
        }
    }
    Ok(())
}
fn check_evidence(r: &ActiveRun, a: &AutomationAnswer) -> bool {
    a.evidence.len() <= 16
        && a.evidence.iter().all(|id| r.evidence.contains(id))
        && (matches!(
            a.outcome.as_str(),
            "needsAttention" | "failed" | "inconclusive"
        ) || !a.evidence.is_empty())
}
pub(crate) async fn host_command(
    ctx: &Ctx,
    workspace: &Path,
    session: &str,
    call: &str,
    input: Value,
    create: bool,
) -> Result<Value> {
    let s = &ctx.automations;
    let input = if create {
        super::create::draft(input, session, (s.now)())?
    } else {
        input
    };
    let action = input["action"].as_str().unwrap_or_default();
    if ctx.tool_io.registered_parent(session).flatten().is_some() {
        return Err(invalid("interactiveParentRequired"));
    }
    if s.unattended(session) {
        return match action {
            "report" => report(s, session, &input["report"]).await,
            "recentCommits" | "backgroundStatus" => observe(ctx, workspace, session, action).await,
            _ => Err(invalid("unattendedManagementDenied")),
        };
    }
    let workspace = workspace
        .to_str()
        .ok_or_else(|| invalid("invalid project"))?
        .to_owned();
    let mut body = input;
    let object = body
        .as_object_mut()
        .ok_or_else(|| invalid("expected command"))?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let proposal = matches!(
        action.as_str(),
        "create" | "update" | "status" | "runNow" | "cancel" | "pauseMany"
    );
    if !proposal
        && !matches!(
            action.as_str(),
            "get" | "list" | "runs" | "getRun" | "preview"
        )
    {
        return Err(invalid("unknown action"));
    }
    if matches!(action.as_str(), "runs" | "list" | "pauseMany") {
        object.insert("workspace".into(), json!(workspace));
    }
    if action == "create" {
        apply_defaults(object, &workspace, session)?;
    }
    if let Some(id) = object.get("id").and_then(Value::as_str) {
        let key = id.to_owned();
        let d = s.db(move |db| db.get(&key)).await?;
        if d.spec.workspace != workspace {
            return Err(invalid("unavailable"));
        }
    }
    if let Some(id) = object.get("runId").and_then(Value::as_str) {
        let key = id.to_owned();
        let r = s.db(move |db| db.get_run(&key)).await?;
        if r.snapshot.workspace != workspace {
            return Err(invalid("unavailable"));
        }
    }
    if !proposal {
        return command(ctx, body).await;
    }
    store_proposal(ctx, &workspace, session, call, body).await
}
async fn store_proposal(
    ctx: &Ctx,
    workspace: &str,
    session: &str,
    call: &str,
    mut body: Value,
) -> Result<Value> {
    let s = &ctx.automations;
    let workspace = workspace.to_owned();
    let id = new_session_id()?;
    body["requestId"] = json!(format!("proposal:{id}"));
    let parsed: Command = serde_json::from_value(body.clone()).map_err(invalid)?;
    if let Command::Create { spec, .. } = parsed {
        super::validate(ctx, &spec).await?;
        super::calendar::preview(&spec.schedule, &spec.end, (s.now)(), 3)?;
    }
    let (key, owner, call_id, write) = (
        id.clone(),
        session.to_owned(),
        call.to_owned(),
        body.clone(),
    );
    let now = (s.now)();
    s.db(move |db| db.propose(&key, &workspace, &owner, &call_id, &write, now))
        .await?;
    Ok(
        json!({"status":"requiresConfirmation","proposalId":id,"command":body,"expiresAt":now+600000}),
    )
}

fn apply_defaults(object: &mut Map<String, Value>, workspace: &str, session: &str) -> Result<()> {
    let spec = object
        .get_mut("spec")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| invalid("missing spec"))?;
    spec.insert("workspace".into(), json!(workspace));
    for (key, v) in [
        ("end", json!({})),
        ("target", json!({"kind":"standalone","worktree":false})),
        ("permission", json!("readOnly")),
        ("notify", json!("findings")),
        ("misfire", json!("skip")),
        ("overlap", json!("skip")),
        (
            "budget",
            json!({"requests":8,"toolCalls":32,"timeoutMinutes":30}),
        ),
    ] {
        spec.entry(key).or_insert(v);
    }
    if let Some(t) = spec.get_mut("target").and_then(Value::as_object_mut) {
        if t.get("kind") == Some(&json!("thread")) {
            t.entry("sessionId").or_insert(json!(session));
        } else {
            t.entry("worktree").or_insert(json!(false));
        }
    }
    Ok(())
}
async fn report(s: &Service, session: &str, input: &Value) -> Result<Value> {
    let mut answer: AutomationAnswer = serde_json::from_value(input.clone()).map_err(invalid)?;
    if !matches!(
        answer.outcome.as_str(),
        "noChange"
            | "findings"
            | "needsAttention"
            | "conditionMet"
            | "conditionNotMet"
            | "inconclusive"
            | "failed"
    ) || answer.summary.trim().is_empty()
        || answer.summary.len() > 4000
    {
        return Err(invalid("invalidOutcome"));
    }
    let (id, fence) = {
        let mut active = s.active.lock().unwrap_or_else(PoisonError::into_inner);
        let (id, r) = active
            .iter_mut()
            .find(|(_, r)| r.engaged && r.session == session && !r.cancel.is_cancelled())
            .ok_or_else(|| invalid("staleInvocation"))?;
        if answer.outcome == "conditionMet"
            && !r
                .condition
                .as_deref()
                .and_then(|c| c.strip_prefix("taskSucceeded:"))
                .is_some_and(|task| {
                    answer
                        .evidence
                        .contains(&format!("task:{task}:completed:0"))
                })
        {
            answer.outcome = "needsAttention".into();
        }
        if !check_evidence(r, &answer) {
            return Err(invalid("evidenceRequired"));
        }
        (id.clone(), r.fence)
    };
    let value = answer.clone();
    let key = id.clone();
    if !s.db(move |db| db.stage_report(&key, fence, &value)).await? {
        return Err(invalid("staleInvocation"));
    }
    if let Some(r) = s
        .active
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_mut(&id)
    {
        r.report = Some(answer);
    }
    Ok(json!({"accepted":true}))
}
async fn observe(ctx: &Ctx, workspace: &Path, session: &str, action: &str) -> Result<Value> {
    let s = &ctx.automations;
    let (value, ids): (Value, Vec<String>) = if action == "recentCommits" {
        let scope = ctx
            .tool_io
            .scope(session)
            .ok_or_else(|| invalid("sessionUnavailable"))?;
        let (git, _) = ctx
            .tool_io
            .git_panel_runners(workspace)
            .await
            .map_err(|e| crate::Error::feature(&e))?;
        let reader = piarc_git::Reader::open(git, scope.root())
            .await
            .map_err(invalid)?
            .ok_or_else(|| invalid("notGit"))?;
        let log = piarc_git::history::log(
            &reader,
            &piarc_protocol::git::GitLogRevs::Head,
            0,
            12,
            None,
            None,
        )
        .await
        .map_err(invalid)?;
        let value = encode(log)?;
        let ids = value["commits"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| c["sha"].as_str())
            .map(|id| format!("commit:{id}"))
            .collect();
        (value, ids)
    } else {
        let tasks: Vec<_> = ctx
            .tool_io
            .tasks()
            .snapshot()
            .tasks
            .into_iter()
            .filter(|t| t.owner_session_id == session)
            .take(32)
            .map(|t| json!({"id":t.task_id,"status":t.status,"exitCode":t.exit_code}))
            .collect();
        let ids = tasks
            .iter()
            .map(|t| {
                format!(
                    "task:{}:{}:{}",
                    t["id"].as_str().unwrap_or_default(),
                    t["status"].as_str().unwrap_or_default(),
                    t["exitCode"]
                )
            })
            .collect();
        (Value::Array(tasks), ids)
    };
    let mut g = s.active.lock().unwrap_or_else(PoisonError::into_inner);
    let r = g
        .values_mut()
        .find(|r| r.engaged && r.session == session && !r.cancel.is_cancelled())
        .ok_or_else(|| invalid("staleInvocation"))?;
    for id in &ids {
        if r.evidence.len() < 128 && !r.evidence.contains(id) {
            r.evidence.push(id.clone());
        }
    }
    Ok(json!({"observation":value,"evidence":ids}))
}
