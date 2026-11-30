//! T18: Core's metadata commands — rename, pin, archive, delete — on open and closed sessions,
//! persisted in the index and surviving a restart; deleting removes the Pi session file and the
//! session's temporary directory.

use piarc_core::composer::UserInput;
use piarc_core::sessions::{Op, SessionPrefsChange};
use serde_json::Value;

use crate::support::{Env, Events, answer, prompt_text, reply, shutdown};
use crate::{open_session, prompt};

fn prefs(title: Option<Option<&str>>, pinned: Option<bool>, archived: Option<bool>) -> Op {
    Op::Prefs(SessionPrefsChange {
        custom_title: title.map(|t| t.map(str::to_owned)),
        pinned,
        archived,
        ..SessionPrefsChange::default()
    })
}

async fn apply(core: &piarc_core::CoreRuntime, id: &str, op: Op) -> piarc_core::Result<Value> {
    let (done, rx) = reply();
    core.session_op(id.to_owned(), op, done).expect("queued");
    answer(rx).await
}

/// Waits for a `core/sessions` snapshot in which session `id` satisfies `pred`.
async fn listed(events: &Events, id: &str, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
    let snapshot = events
        .until(what, |route, v| {
            route == "core/sessions"
                && v["sessions"]
                    .as_array()
                    .is_some_and(|s| s.iter().any(|s| s["id"] == id && pred(s)))
        })
        .await;
    snapshot["sessions"]
        .as_array()
        .and_then(|s| s.iter().find(|s| s["id"] == id))
        .cloned()
        .expect("listed")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn titles_pins_and_archives_persist_and_delete_removes_the_files() {
    let env = Env::new("metadata").await;
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    // Renamed before the first reply: the index has no row yet, the open session keeps it.
    apply(
        &core,
        &id,
        prefs(Some(Some("计划 · plan")), Some(true), None),
    )
    .await
    .expect("renamed while open");
    listed(&events, &id, "the live title", |s| {
        s["title"] == "计划 · plan" && s["pinned"] == true
    })
    .await;
    let turn = prompt(&core, &id, &prompt_text("Question one.", "chat")).await;
    events.turn_completed(&id, &turn).await;

    // Closed, the list comes from the index: the title and pin were stored with the turn.
    let (done, rx) = reply();
    core.close_session(id.clone(), done).expect("queued");
    answer(rx).await.expect("closed");
    let closed = listed(&events, &id, "the stored title", |s| {
        s["open"] == false && s["title"] == "计划 · plan" && s["pinned"] == true
    })
    .await;
    assert_eq!(closed["archived"], false);

    // Closed sessions change through the index; removing the title shows the first message.
    apply(&core, &id, prefs(Some(None), Some(false), None))
        .await
        .expect("renamed while closed");
    listed(&events, &id, "the derived title", |s| {
        s["title"]
            .as_str()
            .is_some_and(|t| t.starts_with("Question one."))
            && s["pinned"] == false
    })
    .await;
    let bad = apply(&core, &id, prefs(Some(Some(" padded ")), None, None))
        .await
        .expect_err("a padded title is refused");
    assert_eq!(
        bad.to_error_object().data.kind,
        piarc_protocol::ErrorKind::InvalidParams
    );

    // Archiving removes the session's temporary directory.
    let temp = env.data.join("sessions").join(&id);
    assert!(temp.is_dir(), "the session had a temporary directory");
    apply(&core, &id, prefs(None, None, Some(true)))
        .await
        .expect("archived");
    listed(&events, &id, "archived", |s| s["archived"] == true).await;
    assert!(!temp.exists(), "archiving removed {}", temp.display());

    let file = core
        .storage()
        .expect("storage")
        .with(|s| s.session(&id))
        .expect("open")
        .expect("read")
        .expect("indexed")
        .file_path;
    assert!(std::path::Path::new(&file).is_file());
    shutdown(core).await;

    deleted_sessions_stay_deleted(&env, &id, &file).await;
}

/// Archiving the shown session: a client that sees it closed must already see it archived. A
/// window still showing it reopens a closed, unarchived session, and reopening recreated the
/// directory the archive removes (t18-sessions on CI's macOS).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_open_session_is_archived_before_it_is_listed_closed() {
    let env = Env::new("archive-open").await;
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let turn = prompt(&core, &id, &prompt_text("Question one.", "chat")).await;
    events.turn_completed(&id, &turn).await;
    let before = events.on("core/sessions").len();
    apply(&core, &id, prefs(None, None, Some(true)))
        .await
        .expect("archived");
    listed(&events, &id, "archived", |s| s["archived"] == true).await;
    let closed_unarchived: Vec<Value> = events
        .on("core/sessions")
        .into_iter()
        .skip(before)
        .filter_map(|snapshot| {
            snapshot["sessions"]
                .as_array()
                .and_then(|s| s.iter().find(|s| s["id"] == id))
                .cloned()
        })
        .filter(|s| s["open"] == false && s["archived"] != true)
        .collect();
    assert!(
        closed_unarchived.is_empty(),
        "listed closed but not archived: {closed_unarchived:?}"
    );
    assert!(!env.data.join("sessions").join(&id).exists());
    shutdown(core).await;
}

/// After a restart the archive flag is still there; delete removes the file and the row, and
/// the session stays deleted after another restart.
async fn deleted_sessions_stay_deleted(env: &Env, id: &str, file: &str) {
    let (core, events) = env.start(env.config(&[]));
    listed(&events, id, "archived after a restart", |s| {
        s["archived"] == true
    })
    .await;
    let (done, rx) = reply();
    core.delete_session(id.to_owned(), done).expect("queued");
    answer(rx).await.expect("deleted");
    assert!(
        !std::path::Path::new(file).exists(),
        "the Pi session file is gone"
    );
    events
        .until("the list without the session", |route, v| {
            route == "core/sessions"
                && v["sessions"]
                    .as_array()
                    .is_some_and(|s| s.iter().all(|s| s["id"] != id))
        })
        .await;
    let (done, rx) = reply();
    core.delete_session(id.to_owned(), done).expect("queued");
    let missing = answer(rx).await.expect_err("already deleted");
    assert_eq!(
        missing.to_error_object().data.kind,
        piarc_protocol::ErrorKind::SessionNotFound
    );
    shutdown(core).await;

    let (core, events) = env.start(env.config(&[]));
    let snapshot = events
        .until("the first list", |route, _| route == "core/sessions")
        .await;
    assert!(
        snapshot["sessions"]
            .as_array()
            .is_some_and(|s| s.iter().all(|s| s["id"] != id)),
        "deleted sessions stay deleted: {snapshot}"
    );
    shutdown(core).await;
}

/// The same while the workspace's Agent Host is still starting: the decision must not let a
/// request reach the first process, which is about to restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_trust_decision_while_the_agent_host_starts_still_lets_a_session_start() {
    let env = Env::new("trust while starting").await;
    let (core, events) = env.start(env.config(&[]));
    let (done, opened) = reply();
    core.open_workspace(env.ws.clone(), done).expect("queued");
    // Decide as soon as Core lists the workspace as starting, before it is ready.
    events
        .until("the workspace starting", |route, v| {
            route == "core/workspaces"
                && v["workspaces"]
                    .as_array()
                    .is_some_and(|w| w.iter().any(|w| w["host"] == "starting"))
        })
        .await;
    let (decided_tx, decided_rx) = tokio::sync::oneshot::channel();
    let version = core
        .trust()
        .expect("trust")
        .view(&env.ws)
        .await
        .expect("view")
        .version;
    core.trust_view(env.ws.clone(), Some((true, version)), move |result| {
        let _ = decided_tx.send(result.map(|view| view.trusted));
    })
    .expect("queued");
    assert!(decided_rx.await.expect("answered").expect("decided"));
    let (done, rx) = reply();
    core.create_session(env.ws.clone(), None, crate::support::mock_model(), done)
        .expect("queued");
    let created = answer(rx)
        .await
        .expect("the session starts on the restarted host");
    answer(opened).await.expect("the workspace opened");
    let id = created["sessionId"].as_str().expect("an id").to_owned();
    let turn = prompt(&core, &id, &prompt_text("Question one.", "chat")).await;
    assert_eq!(
        events.turn_completed(&id, &turn).await["status"],
        "completed"
    );
    // The session being created is not reopened on the first process (it does not exist
    // there yet), so it never shows as failed.
    let errors: Vec<Value> = events
        .on("core/sessions")
        .into_iter()
        .flat_map(|snapshot| snapshot["sessions"].as_array().cloned().unwrap_or_default())
        .filter(|session| session["id"] == id.as_str() && session["status"] == "error")
        .collect();
    assert!(
        errors.is_empty(),
        "the new session showed an error: {errors:?}"
    );
    shutdown(core).await;
}

/// Deleting an open session that is running closes it first (its Agent Host stops writing).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleting_an_open_session_closes_it_first() {
    let env = Env::new("delete open").await;
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let turn = prompt(&core, &id, &prompt_text("Question one.", "chat")).await;
    events.turn_completed(&id, &turn).await;
    let (done, rx) = reply();
    core.delete_session(id.clone(), done).expect("queued");
    answer(rx).await.expect("deleted while open");
    let (done, rx) = reply();
    core.session_op(id.clone(), Op::Prompt(UserInput::text("again")), done)
        .expect("queued");
    let gone = answer(rx).await.expect_err("no longer open");
    assert_eq!(
        gone.to_error_object().data.kind,
        piarc_protocol::ErrorKind::SessionNotFound
    );
    shutdown(core).await;
}

/// A session created right after a trust decision lands on the restarted Agent Host instead of
/// failing on the one that is shutting down (T18: the trust dialog is answered, then the session
/// is created at once).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_created_right_after_a_trust_decision_starts() {
    let env = Env::new("trust then create").await;
    let (core, events) = env.start(env.config(&[]));
    let (done, rx) = reply();
    core.open_workspace(env.ws.clone(), done).expect("queued");
    answer(rx).await.expect("the workspace opens");
    for trusted in [true, false, true] {
        let (decided_tx, decided_rx) = tokio::sync::oneshot::channel();
        let version = core
            .trust()
            .expect("trust")
            .view(&env.ws)
            .await
            .expect("view")
            .version;
        core.trust_view(env.ws.clone(), Some((trusted, version)), move |result| {
            let _ = decided_tx.send(result.map(|view| view.trusted));
        })
        .expect("queued");
        assert_eq!(
            decided_rx.await.expect("answered").expect("decided"),
            trusted
        );
        let (done, rx) = reply();
        core.create_session(env.ws.clone(), None, crate::support::mock_model(), done)
            .expect("queued");
        let created = answer(rx)
            .await
            .expect("the session starts on the restarted host");
        let id = created["sessionId"].as_str().expect("an id").to_owned();
        let turn = prompt(&core, &id, &prompt_text("Question one.", "chat")).await;
        assert_eq!(
            events.turn_completed(&id, &turn).await["status"],
            "completed"
        );
    }
    shutdown(core).await;
}

/// Session files Core has not indexed yet (written while it was closed, or a lost index) show in
/// the session list once the startup sync read them: the sync is followed by a new snapshot.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sessions_indexed_at_startup_reach_the_list() {
    let env = Env::new("startup index").await;
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let turn = prompt(&core, &id, &prompt_text("Question one.", "chat")).await;
    events.turn_completed(&id, &turn).await;
    shutdown(core).await;
    // The index is gone; the session file is still there.
    for name in ["core.sqlite", "core.sqlite-wal", "core.sqlite-shm"] {
        let _ = std::fs::remove_file(env.data.join(name));
    }
    let (core, events) = env.start(env.config(&[]));
    listed(&events, &id, "the session from its file", |_| true).await;
    shutdown(core).await;
}

/// A new session is listed under its first message while its first turn still runs (Pi writes
/// the file, and the index learns the title, only after the first reply): the sidebar and the
/// notifications name it from the start.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_session_is_listed_under_its_first_message_while_it_runs() {
    let env = Env::new("live title").await;
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let text = prompt_text("Run the three tools.", "abort-tools");
    prompt(&core, &id, &text).await;
    let running = listed(&events, &id, "the running session with its title", |s| {
        s["status"] == "running" && s["title"].is_string()
    })
    .await;
    assert_eq!(running["title"], text.as_str());
    let (done, rx) = reply();
    core.session_op(id.clone(), Op::Abort, done)
        .expect("queued");
    answer(rx).await.expect("aborted");
    shutdown(core).await;
}

/// A session reopened from its file shows the context usage it showed before it closed (the
/// last reply's reported input), not a fresh estimate, before it makes a request.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resumed_session_reports_the_context_usage_it_had() {
    let env = Env::new("resumed-usage").await;
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let turn = prompt(&core, &id, &prompt_text("Question one.", "context-usage")).await;
    events.turn_completed(&id, &turn).await;
    let live = apply(&core, &id, Op::ContextUsage)
        .await
        .expect("the open session's usage");
    assert_eq!(live["tokens"], 1500, "{live}");
    assert_eq!(live["source"], "provider");

    let (done, rx) = reply();
    core.close_session(id.clone(), done).expect("queued");
    answer(rx).await.expect("closed");
    let refused = apply(&core, &id, Op::ContextUsage)
        .await
        .expect_err("a closed session has no usage until it is reopened");
    assert_eq!(
        refused.to_error_object().data.kind,
        piarc_protocol::ErrorKind::SessionNotFound
    );
    let (done, rx) = reply();
    core.resume_session(id.clone(), done).expect("queued");
    answer(rx).await.expect("resumed");

    let resumed = apply(&core, &id, Op::ContextUsage)
        .await
        .expect("the resumed session's usage");
    for field in [
        "tokens",
        "source",
        "contextWindow",
        "autoCompactThreshold",
        "autoCompact",
    ] {
        assert_eq!(resumed[field], live[field], "{field}: {resumed} vs {live}");
    }
    let sum: u64 = resumed["categories"]
        .as_object()
        .expect("categories")
        .values()
        .filter_map(Value::as_u64)
        .sum();
    assert_eq!(sum, 1500, "the categories add up to the total: {resumed}");
    shutdown(core).await;
}
