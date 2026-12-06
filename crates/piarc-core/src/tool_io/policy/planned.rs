//! Approval of the files an edit Core planned would change: an `LSP` rename, code action or
//! move (ADR-0148) and an `AstEdit` rewrite (ADR-0149).
//!
//! The call passes the tool gate as a host tool (its own deny and ask rules and PreToolUse
//! hooks still apply). Its edits are known only once Core computed them, so Core decides them
//! here, on the planned files: each path goes through the ladder exactly as an `Edit` of that
//! path would (deny, ask and allow rules, the mode, protected paths), the strictest answer
//! wins, and a card shows every file's diff when the user has to decide. The card offers only
//! "allow once" and "deny": an allowance saved for one change would cover edits the user never
//! saw.

use piarc_protocol::diff::FileDiff;

use super::*;

/// The decision on a planned edit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::tool_io) enum Verdict {
    /// Write it.
    Allowed,
    /// Do not write it; the reason is for the model.
    Denied(String),
}

/// What the card shows.
pub(in crate::tool_io) struct PlannedChange<'a> {
    /// The tool whose call planned the change (`LSP`, `AstEdit`).
    pub tool: &'static str,
    /// The session and the call.
    pub session_id: &'a str,
    pub call_id: &'a str,
    /// One line naming the change (`Renamed addNumbers to sum (3 files)`).
    pub summary: String,
    /// The files written, removed or created, resolved.
    pub paths: Vec<PathBuf>,
    /// Their diffs, in the same order.
    pub diffs: Vec<FileDiff>,
}

impl ToolIo {
    /// The permission ladder on every planned file: whether a card is needed (`Ok(true)`), or
    /// the refusal that ends the whole edit.
    async fn rule_planned_edit(
        &self,
        s: &Arc<SessionIo>,
        services: &Services,
        settings: &Settings,
        change: &PlannedChange<'_>,
    ) -> Result<Result<bool, Verdict>, ErrorObject> {
        let rules = rules_of(s, settings);
        let places = assess::Places::new(&s.scope);
        let mut ask = false;
        for path in &change.paths {
            let shown = display(path);
            // What the model is told is relative to the file root, like every other result.
            let label = s.scope.label(path);
            let boundary = path_boundary(&s.scope, &shown, true)?;
            if boundary == Boundary::Outside {
                return Ok(Err(Verdict::Denied(format!(
                    "The edit would change {label}, outside the workspace; nothing was changed."
                ))));
            }
            let mut input = assess::file_call(&rules, &places, "Edit", path, path, boundary).input;
            let (_, ruling) =
                lock(&s.policy).ruling(services, settings, change.session_id, &mut input);
            match ruling.outcome {
                Outcome::Deny => {
                    let why = match ruling.step {
                        "planMode" => "The session is in plan mode: present the plan with ExitPlanMode before editing.".to_owned(),
                        _ => format!("Permission rules deny editing {label}."),
                    };
                    self.audit_planned(s, change, "denied", ruling.step).await?;
                    return Ok(Err(Verdict::Denied(format!("{why} Nothing was changed."))));
                }
                Outcome::Ask => ask = true,
                Outcome::Allow => {}
            }
        }
        Ok(Ok(ask))
    }

    /// Decides the planned files of an edit, asking the user when any file needs it.
    ///
    /// # Errors
    ///
    /// The session is unknown, settings cannot be read, or the audit fails.
    pub(in crate::tool_io) async fn approve_planned_edit(
        &self,
        change: PlannedChange<'_>,
        peer: &Peer,
    ) -> Result<Verdict, ErrorObject> {
        let s = self.session(change.session_id)?;
        let services = self.services()?;
        let settings = session_settings(services, &s).await?;
        let ask = match self.rule_planned_edit(&s, services, &settings, &change).await? {
            Ok(ask) => ask,
            Err(denied) => return Ok(denied),
        };
        if !ask {
            self.audit_planned(&s, &change, "allowed", "rules").await?;
            return Ok(Verdict::Allowed);
        }
        let params = PolicyEvaluateParams {
            session_id: change.session_id.to_owned(),
            tool_call_id: change.call_id.to_owned(),
            tool: change.tool.into(),
            input: Default::default(),
            staged_input_bytes: None,
            parent_session_id: None,
            agent_type: None,
            requires_user_interaction: true,
            effort: None,
        };
        let mut card = new_request(change.session_id, change.tool, peer)?;
        card.kind = ApprovalKind::FileChange;
        card.command = Some(change.summary.clone());
        card.path = change.paths.first().map(|p| display(p));
        // Only "allow once" and "deny": the change is reviewed every time.
        card.protected_path = Some(true);
        card.diff = change.diffs.first().cloned();
        card.files = change.diffs.clone();
        let generation = memory::generation(&s);
        let Some((answer, ack)) =
            wait_for_user(&s, services, &params, &card, peer, &generation).await?
        else {
            return Ok(Verdict::Denied(LOST.into()));
        };
        let accepted = answer.decision != ApprovalDecision::Deny;
        let _ = ack.send(Ok(()));
        let alive = !generation.is_cancelled() && !peer.is_closed();
        self.audit_planned(
            &s,
            &change,
            if accepted && alive {
                "approved"
            } else {
                "rejected"
            },
            "user",
        )
        .await?;
        if accepted && alive {
            Ok(Verdict::Allowed)
        } else {
            let feedback = answer
                .feedback
                .as_deref()
                .filter(|f| !f.trim().is_empty())
                .map(|f| format!(" The user said: {f}"))
                .unwrap_or_default();
            Ok(Verdict::Denied(format!(
                "The user rejected the edit; nothing was changed.{feedback}"
            )))
        }
    }

    async fn audit_planned(
        &self,
        s: &SessionIo,
        change: &PlannedChange<'_>,
        decision: &str,
        step: &str,
    ) -> Result<(), ErrorObject> {
        let files: Vec<String> = change.diffs.iter().map(|d| d.path.clone()).collect();
        let detail = json!({
            "tool": change.tool,
            "toolCallId": change.call_id,
            "decision": decision,
            "step": step,
            "summary": change.summary,
            "files": files,
        });
        self.services()?
            .record("permission", change.session_id, s.project(), &detail)
            .await
    }
}
