//! Desktop operations consume their own policy grant once, then check the live target,
//! content disclosure and control lease. No desktop text or pixels are included in the journal.
use super::{ToolIo, policy};
use piarc_host::Peer;
use piarc_protocol::{
    ErrorKind, ErrorObject,
    computer::{ComputerAction, ComputerInput, ComputerRunParams, ComputerStep},
    policy::PermissionMode,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
type Answer = std::result::Result<Value, ErrorObject>;
fn refusal(code: &str) -> ErrorObject {
    ErrorObject::new(ErrorKind::PermissionDenied, code, false)
}
struct Call<'a> {
    id: &'a str,
    call: &'a str,
    run: String,
    mode: PermissionMode,
    peer: &'a Peer,
    ctx: Option<&'a crate::sessions::Ctx>,
    cancel: CancellationToken,
}
impl ToolIo {
    pub(crate) async fn computer_run(
        &self,
        raw: Value,
        peer: Peer,
        ctx: Option<&crate::sessions::Ctx>,
    ) -> Answer {
        let params: ComputerRunParams =
            serde_json::from_value(raw.clone()).map_err(|_| refusal("invalidRequest"))?;
        let input = raw["input"]
            .as_object()
            .ok_or_else(|| refusal("invalidRequest"))?;
        let (owner, project, mode) = self.claim_native_tool(
            "Computer",
            &params.session_id,
            &params.tool_call_id,
            input,
            &peer,
        )?;
        let s = self.session(&params.session_id)?;
        if owner != params.session_id
            || s.subagent.is_some()
            || !self.computer.ready(&project)
            || !policy::computer_trusted(self, &s).await?
        {
            return Err(refusal("desktopUnavailable"));
        }
        let steps = match params.input {
            ComputerInput::Step(s) => vec![s],
            ComputerInput::Batch { batch } if (1..=8).contains(&batch.len()) => batch,
            _ => return Err(refusal("invalidBatch")),
        };
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|_| refusal("runtimeUnavailable"))?;
        let c = Call {
            run: format!("{:032x}", u128::from_ne_bytes(nonce)),
            id: &params.session_id,
            call: &params.tool_call_id,
            mode,
            peer: &peer,
            ctx,
            cancel: CancellationToken::new(),
        };
        if !self.computer.start_call(c.id, &c.run, c.cancel.clone()) {
            return Err(refusal("busy"));
        }
        let watch_done = CancellationToken::new();
        let (done, peer_cancel, watched) = (watch_done.clone(), c.cancel.clone(), peer.clone());
        let watcher = tokio::spawn(async move {
            tokio::select! {biased; ()=done.cancelled()=>{},()=watched.closed()=>peer_cancel.cancel()}
        });
        let result = self.desktop_steps(&c, steps).await;
        watch_done.cancel();
        let _ = watcher.await;
        self.computer.end_call(c.id, &c.run);
        result
    }
    async fn desktop_window_scope(
        &self,
        c: &Call<'_>,
        app: &str,
        window: &str,
    ) -> std::result::Result<(), ErrorObject> {
        let principals = self.desktop_scope(c, app).await?;
        let request = json!({"op":"windows","app":app,"principals":principals});
        let discover = || self.computer.command(request.clone(), &c.cancel);
        let material = discover().await.map_err(refusal)?;
        let Some((ordinal, count, title)) = window_choice(&material, window)? else {
            return Ok(());
        };
        let bound = format!("window:{app}:{window}:{title}");
        if self.computer.scope(c.id, &bound) {
            return Ok(());
        }
        let name = self
            .computer
            .app_name(c.id, app)
            .ok_or_else(|| refusal("selectApplication"))?;
        let summary = format!(
            "Confirm window {ordinal} of {count} for this session. Its title is shown in the native confirmation."
        );
        if !self.computer.choose_window(c.id, &c.run, &summary, title) {
            return Err(refusal("cancelled"));
        }
        let answer = self
            .ask_native_operation(
                c.id,
                c.call,
                ("ComputerControl", &name),
                summary.clone(),
                c.peer,
                &c.cancel,
            )
            .await;
        self.computer.end_window_choice(c.id, &summary);
        answer?;
        let current = discover().await.map_err(refusal)?;
        let rows = current["windows"]
            .as_array()
            .ok_or_else(|| refusal("invalidResponse"))?;
        if !rows
            .iter()
            .any(|r| r["id"] == window && r["title"] == title)
            || rows.iter().filter(|r| r["title"] == title).count() != 1
        {
            return Err(refusal("staleWindow"));
        }
        if !self.computer.remember_scope(c.id, &c.run, &bound) {
            return Err(refusal("cancelled"));
        }
        Ok(())
    }
    async fn desktop_steps(&self, c: &Call<'_>, steps: Vec<ComputerStep>) -> Answer {
        let mut results = Vec::with_capacity(steps.len());
        let mut stopped = false;
        let mut previous: Option<(String, String, String)> = None;
        for (i, mut step) in steps.into_iter().enumerate() {
            if c.cancel.is_cancelled() {
                stopped = true;
                break;
            }
            if let ComputerStep::Act {
                app,
                window,
                observation,
                ..
            } = &mut step
                && observation == "previous"
            {
                if let Some((_, _, o)) = previous.take().filter(|(a, w, _)| a == app && w == window)
                {
                    *observation = o;
                } else {
                    results.push(json!({"error":"staleObservation","delivery":"notSent"}));
                    stopped = true;
                    break;
                }
            }
            let result = match self.desktop_step(c, i as u32, step).await {
                Ok(r) => r,
                Err(e) => json!({"error":e.message,"delivery":"notSent"}),
            };
            stopped = result.get("error").is_some()
                || result.get("delivery") == Some(&json!("possiblySent"))
                || result.get("refused") == Some(&Value::Bool(true))
                || result.get("satisfied") == Some(&Value::Bool(false));
            previous = result["app"]
                .as_str()
                .zip(result["window"].as_str())
                .zip(result["observation"].as_str())
                .map(|((a, w), o)| (a.into(), w.into(), o.into()));
            results.push(result);
            if stopped {
                break;
            }
        }
        Ok(json!({"results":results,"stopped":stopped}))
    }
    async fn desktop_scope(&self, c: &Call<'_>, app: &str) -> Answer {
        if !self.computer.authorized_target(c.id, app) {
            return Err(refusal("selectApplication"));
        }
        let native = self
            .computer
            .command(json!({"op":"identity","app":app}), &c.cancel)
            .await
            .map_err(refusal)?;
        let principals = native["principals"]
            .as_array()
            .filter(|p| !p.is_empty())
            .ok_or_else(|| refusal("scopeDenied"))?;
        if !self.computer.permitted(principals) {
            return Err(refusal("scopeDenied"));
        }
        let bound = format!("{app}:{}", native["principals"]);
        if self.computer.scope(c.id, &bound) {
            return Ok(native["principals"].clone());
        }
        let name = self
            .computer
            .app_name(c.id, app)
            .ok_or_else(|| refusal("selectApplication"))?;
        self.ask_native_operation(c.id,&format!("computer-read-{}",c.call),("ComputerControl",&name),
            "Read window and control structure and scroll verified views for this session. Screen text and pixels stay local.".into(),c.peer,&c.cancel).await?;
        if c.cancel.is_cancelled() {
            return Err(refusal("cancelled"));
        }
        if !self.computer.remember_scope(c.id, &c.run, &bound) {
            return Err(refusal("cancelled"));
        }
        Ok(native["principals"].clone())
    }
    async fn desktop_step(&self, c: &Call<'_>, index: u32, step: ComputerStep) -> Answer {
        match step {
            ComputerStep::Applications => Ok(self.computer.selected(c.id)),
            ComputerStep::FindApps { query } => self.find_apps(c, index, query).await,
            ComputerStep::Windows { app } => self.app_windows(c, app).await,
            ComputerStep::Observe {
                app,
                window,
                query,
                image,
                crop,
            } => {
                self.desktop_window_scope(c, &app, &window).await?;
                if query.as_ref().is_some_and(|q| q.len() > 256) {
                    return Err(refusal("invalidRequest"));
                }
                if image == Some(true) {
                    let name = self
                        .computer
                        .app_name(c.id, &app)
                        .ok_or_else(|| refusal("selectApplication"))?;
                    self.ask_native_operation(c.id,&format!("computer-frame-{}-{index}",c.call),("ComputerControl",&name),
                        "Capture this window for local preview and pixel-bound input. The image stays on this device.".into(),c.peer,&c.cancel).await?;
                }
                self.desktop_observe(
                    c,
                    &app,
                    &window,
                    query.as_deref(),
                    image.unwrap_or(false),
                    crop,
                )
                .await
            }
            ComputerStep::Locate {
                app,
                window,
                observation,
                query,
            } => {
                self.desktop_window_scope(c, &app, &window).await?;
                self.locate(c, (&app, &window, &observation), &query).await
            }
            ComputerStep::Wait {
                app,
                window,
                query,
                timeout_ms,
            } => self.wait_for(c, app, window, query, timeout_ms).await,
            ComputerStep::Act {
                app,
                window,
                observation,
                action,
                foreground,
            } => {
                if c.mode == PermissionMode::Plan {
                    return Err(refusal("planMode"));
                }
                self.desktop_window_scope(c, &app, &window).await?;
                self.desktop_action(
                    c,
                    index,
                    (&app, &window, &observation),
                    action,
                    foreground.unwrap_or(false),
                )
                .await
            }
        }
    }
    async fn locate(&self, c: &Call<'_>, target: (&str, &str, &str), query: &str) -> Answer {
        let ctx = c.ctx.ok_or_else(|| refusal("visionUnavailable"))?;
        crate::sessions::computer_vision::locate(
            ctx, c.id, c.call, c.peer, &c.cancel, target, query,
        )
        .await
    }
    async fn find_apps(&self, c: &Call<'_>, index: u32, query: String) -> Answer {
        if query.trim().is_empty() || query.len() > 128 {
            return Err(refusal("invalidRequest"));
        }
        self.ask_native_operation(
            c.id,
            &format!("computer-find-{}-{index}", c.call),
            ("ComputerControl", "Local desktop"),
            format!(
                "Return up to five local application names matching {query:?} to this conversation."
            ),
            c.peer,
            &c.cancel,
        )
        .await?;
        let found = self
            .computer
            .search(&query)
            .await
            .map_err(|e| e.to_error_object())?;
        let mut rows = Vec::new();
        for entry in found.as_array().into_iter().flatten().take(5) {
            if let (Some(id), Some(name)) = (entry["id"].as_str(), entry["name"].as_str()) {
                self.computer
                    .select(c.id, id, name)
                    .map_err(|e| e.to_error_object())?;
                rows.push(json!({"id":id,"name":name}));
            }
        }
        Ok(json!({"apps":rows}))
    }
    async fn wait_for(
        &self,
        c: &Call<'_>,
        app: String,
        window: String,
        query: String,
        timeout_ms: u64,
    ) -> Answer {
        if query.trim().is_empty() || query.len() > 256 || !(100..=10000).contains(&timeout_ms) {
            return Err(refusal("invalidRequest"));
        }
        self.desktop_window_scope(c, &app, &window).await?;
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let r = self
                .desktop_observe(c, &app, &window, Some(&query), false, None)
                .await?;
            if r["elements"].as_array().is_some_and(|a| !a.is_empty()) {
                return Ok(
                    json!({"satisfied":true,"observation":r["observation"],"elements":r["elements"]}),
                );
            }
            if Instant::now() >= deadline {
                return Ok(json!({"satisfied":false}));
            }
            tokio::select! {biased; ()=c.cancel.cancelled()=>return Err(refusal("cancelled")),()=tokio::time::sleep(Duration::from_millis(200))=>{}}
        }
    }
    async fn app_windows(&self, c: &Call<'_>, app: String) -> Answer {
        let principals = self.desktop_scope(c, &app).await?;
        let r = self
            .computer
            .command(
                json!({"op":"windows","app":app,"principals":principals}),
                &c.cancel,
            )
            .await
            .map_err(refusal)?;
        let rows = r["windows"]
            .as_array()
            .ok_or_else(|| refusal("invalidResponse"))?;
        Ok(
            json!({"windows":rows.iter().enumerate().map(|(i,w)|json!({"id":w["id"],"ordinal":i+1})).collect::<Vec<_>>()}),
        )
    }
    async fn desktop_observe(
        &self,
        c: &Call<'_>,
        app: &str,
        window: &str,
        query: Option<&str>,
        image: bool,
        crop: Option<piarc_protocol::computer::ComputerCrop>,
    ) -> Answer {
        let mut r = self
            .computer
            .command(
                json!({"op":"observe","app":app,"window":window,"image":image,"crop":crop}),
                &c.cancel,
            )
            .await
            .map_err(refusal)?;
        let observation = r["observation"]
            .as_str()
            .ok_or_else(|| refusal("invalidResponse"))?
            .to_owned();
        let needle = query.unwrap_or("").to_lowercase();
        let elements=r["elements"].as_array().ok_or_else(||refusal("invalidResponse"))?.iter()
            .filter(|e|matches_query(e,&needle))
            .map(|e|json!({"element":e["element"],"role":e["role"],"enabled":e["enabled"],"selected":e["selected"]}))
            .collect::<Vec<_>>();
        if !self
            .computer
            .observe_for(c.id, &c.run, window, &observation)
        {
            return Err(refusal("cancelled"));
        }
        if let Some(png) = r["png"].take().as_str() {
            self.computer
                .preview(c.id, app, window, &observation, png, &r["frame"]);
        }
        Ok(
            json!({"app":app,"window":window,"observation":observation,"frame":r["frame"],"complete":r["complete"],"elements":elements}),
        )
    }
    async fn desktop_action(
        &self,
        c: &Call<'_>,
        index: u32,
        target: (&str, &str, &str),
        action: ComputerAction,
        foreground: bool,
    ) -> Answer {
        let (app, window, observation) = target;
        if !self.computer.claim_observation(c.id, window, observation) {
            return Err(refusal("staleObservation"));
        }
        let name = self
            .computer
            .app_name(c.id, app)
            .ok_or_else(|| refusal("selectApplication"))?;
        let value = serde_json::to_value(action).map_err(|_| refusal("invalidRequest"))?;
        let kind = value["kind"]
            .as_str()
            .ok_or_else(|| refusal("invalidRequest"))?
            .to_owned();
        let mut request = json!({"op":"act","app":app,"window":window,"observation":observation,"action":value,"foreground":foreground,"checkOnly":true});
        let admissible = self
            .computer
            .command(request.clone(), &c.cancel)
            .await
            .map_err(refusal)?;
        if admissible["eligible"] != true {
            return Err(refusal("scopeDenied"));
        }
        request["checkOnly"] = Value::Bool(false);
        let mut summary = value.clone();
        if let Some(typed) = value["text"].as_str() {
            summary
                .as_object_mut()
                .expect("typed action is an object")
                .remove("text");
            summary["characters"] = json!(typed.chars().count());
        }
        let review = json!({"app":name,"window":window,"action":summary,"foreground":foreground});
        if kind != "scroll" || foreground {
            self.ask_native_operation(
                c.id,
                &format!("computer-act-{}-{index}", c.call),
                ("ComputerControl", &name),
                review.to_string(),
                c.peer,
                &c.cancel,
            )
            .await?;
        }
        if c.cancel.is_cancelled() || !self.computer.write_lease(&c.run, window, foreground) {
            return Err(refusal("busyOrCancelled"));
        }
        let r = self
            .dispatch_desktop(c, index, (&kind, app, window), request)
            .await;
        self.computer.release_write(&c.run, window);
        r
    }
    async fn dispatch_desktop(
        &self,
        c: &Call<'_>,
        step: u32,
        target: (&str, &str, &str),
        request: Value,
    ) -> Answer {
        let storage = &self.services()?.storage;
        let (kind, app, window) = target;
        let (session, call) = (c.id.to_owned(), c.call.to_owned());
        let details = (kind.to_owned(), app.to_owned(), window.to_owned());
        let accepted = storage
            .run(move |s| {
                let now = crate::storage::now_ms();
                let op = piarc_store::computer::ComputerOperation {
                    session: &session,
                    call: &call,
                    step,
                    kind: &details.0,
                    app: &details.1,
                    window: &details.2,
                    now,
                };
                if !s.reserve_computer_operation(&op)? {
                    return Ok(false);
                }
                s.transition_computer_operation(
                    &session,
                    &call,
                    step,
                    "reserved",
                    "dispatching",
                    now,
                )
            })
            .await
            .map_err(|_| refusal("journalUnavailable"))?
            .map_err(|_| refusal("journalUnavailable"))?;
        if !accepted {
            return Err(refusal("alreadyHandled"));
        }
        let result = match self.computer.command(request, &c.cancel).await {
            Ok(r) => r,
            Err(
                e @ ("staleWindow"
                | "staleObservation"
                | "unsupported"
                | "appNotRunning"
                | "userTakeoverRequired"
                | "osPermissionRequired"
                | "frameUnavailable"
                | "incompleteObservation"
                | "busy"
                | "disabled"
                | "notConnected"
                | "invalidRequest"
                | "scopeDenied"),
            ) => json!({"delivery":"notSent","effect":"unknown","error":e}),
            Err(_) => json!({"delivery":"possiblySent","effect":"unknown"}),
        };
        let status = receipt_status(&result);
        let (session, call) = (c.id.to_owned(), c.call.to_owned());
        let finished = storage
            .run(move |s| {
                s.transition_computer_operation(
                    &session,
                    &call,
                    step,
                    "dispatching",
                    status,
                    crate::storage::now_ms(),
                )
            })
            .await;
        if !matches!(finished, Ok(Ok(true))) {
            return Ok(
                json!({"delivery":"possiblySent","effect":"unknown","error":"journalUnavailable"}),
            );
        }
        Ok(result)
    }
}

fn receipt_status(result: &Value) -> &'static str {
    if result["error"] == "unsupported" {
        "unsupported"
    } else if result["effect"] == "confirmed" {
        "confirmed"
    } else {
        match result["delivery"].as_str() {
            Some("sent") => "sent",
            Some("notSent") => "notSent",
            _ => "possiblySent",
        }
    }
}

fn window_choice<'a>(
    reply: &'a Value,
    window: &str,
) -> std::result::Result<Option<(usize, usize, &'a str)>, ErrorObject> {
    let rows = reply["windows"]
        .as_array()
        .ok_or_else(|| refusal("invalidResponse"))?;
    let index = rows
        .iter()
        .position(|r| r["id"] == window)
        .ok_or_else(|| refusal("staleWindow"))?;
    if rows.len() == 1 {
        return Ok(None);
    }
    let title = rows[index]["title"]
        .as_str()
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| refusal("ambiguousWindow"))?;
    if rows.iter().filter(|r| r["title"] == title).count() != 1 {
        return Err(refusal("ambiguousWindow"));
    }
    Ok(Some((index + 1, rows.len(), title)))
}

/// Whether an observed element matches the model's lowercase label query. The label and the
/// service's alias (the plain digit of a localized digit button) stay in Core.
fn matches_query(element: &Value, needle: &str) -> bool {
    needle.is_empty()
        || element["label"]
            .as_str()
            .is_some_and(|v| v.to_lowercase().contains(needle))
        || element["alias"].as_str() == Some(needle)
}

#[cfg(test)]
mod query_tests {
    use super::*;
    // Windows Calculator names its digit buttons in the UI language ("七", "Seven"). The
    // model asks for "7"; the service's alias lets that match without the label leaving Core.
    #[test]
    fn a_digit_query_matches_a_localized_digit_button_by_its_alias() {
        let seven = json!({"label":"七","alias":"7"});
        assert!(matches_query(&seven, "7"));
        assert!(matches_query(&seven, "七"));
        assert!(!matches_query(&seven, "1"));
        assert!(!matches_query(&json!({"label":"平方","alias":null}), "2"));
        assert!(matches_query(&json!({"label":"Divide by"}), "divide"));
        assert!(matches_query(&json!({"label":"x"}), ""));
    }
}

#[cfg(test)]
mod window_tests {
    use super::*;
    #[test]
    fn two_windows_require_an_unambiguous_local_confirmation() {
        let two = json!({"windows":[{"id":"a","title":"First"},{"id":"b","title":"Second"}]});
        assert_eq!(window_choice(&two, "b").unwrap(), Some((2, 2, "Second")));
        assert!(window_choice(&two, "stale").is_err());
        let ambiguous =
            json!({"windows":[{"id":"a","title":"Untitled"},{"id":"b","title":"Untitled"}]});
        assert!(window_choice(&ambiguous, "a").is_err());
        assert_eq!(
            window_choice(&json!({"windows":[{"id":"one"}]}), "one").unwrap(),
            None
        );
    }
}
