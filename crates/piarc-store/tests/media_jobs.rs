//! Remote jobs keep the provider's receipt across restarts and cannot spend twice on replay.
use piarc_store::{Store, media_jobs::MediaJob};
use serde_json::json;

fn job(id: &str, call: &str) -> MediaJob {
    MediaJob {
        id: id.into(),
        session: "s".into(),
        turn: "t".into(),
        call: call.into(),
        created: 100,
        revision: 0,
        state: json!({"phase":"submitting","reservedCredits":12}),
    }
}

#[test]
fn reserve_once_and_reconcile_only_the_existing_remote_task() {
    let store = Store::open_in_memory(1).unwrap();
    let mut first = job("g1", "call");
    assert!(store.reserve_media_job(&first, 0, 20).unwrap());
    assert!(!store.reserve_media_job(&job("g2", "call"), 0, 20).unwrap());
    assert!(!store.reserve_media_job(&job("g3", "other"), 0, 20).unwrap());
    let stale = first.clone();
    first.state["remoteId"] = json!("r1");
    first.state["phase"] = json!("queued");
    assert!(store.advance_media_job(&mut first).unwrap());
    assert!(!store.advance_media_job(&mut stale.clone()).unwrap());
    store.interrupt_media_submissions().unwrap();
    assert_eq!(
        store.recoverable_media_jobs().unwrap()[0].state["remoteId"],
        "r1"
    );
    assert!(
        store
            .media_job_for_call("other", "t", "call")
            .unwrap()
            .is_none()
    );
}

#[test]
fn interrupted_submission_stays_unknown_and_keeps_its_budget() {
    let store = Store::open_in_memory(1).unwrap();
    assert!(store.reserve_media_job(&job("g", "call"), 0, 20).unwrap());
    store.interrupt_media_submissions().unwrap();
    let row = store.media_job_for_call("s", "t", "call").unwrap().unwrap();
    assert_eq!(row.state["phase"], "submissionUnknown");
    assert!(store.recoverable_media_jobs().unwrap().is_empty());
    assert!(
        !store
            .reserve_media_job(&job("new", "other"), 0, 20)
            .unwrap()
    );
}

#[test]
fn deleting_a_session_does_not_replenish_its_paid_budget() {
    let mut s = Store::open_in_memory(1).unwrap();
    let mut j = job("g", "first");
    assert!(s.reserve_media_job(&j, 0, 20).unwrap());
    j.state["credits"] = json!(8);
    j.state["phase"] = json!("completed");
    assert!(s.advance_media_job(&mut j).unwrap());
    s.remove_session("s").unwrap();
    assert_eq!(s.media_credits_used(0).unwrap(), 8.0);
    assert!(!s.reserve_media_job(&job("g2", "new"), 0, 19).unwrap());
}

#[test]
fn hidden_branch_receipts_and_late_results_do_not_cross_branches() {
    let s = Store::open_in_memory(1).unwrap();
    let mut j = job("g", "a");
    assert!(s.reserve_media_job(&j, 0, 20).unwrap());
    j.state["phase"] = json!("generating");
    j.state["remoteId"] = json!("r");
    assert!(s.advance_media_job(&mut j).unwrap());
    s.hide_session_media("s").unwrap();
    assert!(s.session_media_job("s", "g").unwrap().is_none());
    assert!(s.recoverable_media_jobs().unwrap().is_empty());
    assert!(!s.advance_media_job(&mut j).unwrap());
    assert!(s.pending_media_branch("s").unwrap());
    s.reveal_media_job("g").unwrap();
    assert!(s.recoverable_media_jobs().unwrap().is_empty());
    s.finish_media_branch("s").unwrap();
    assert!(!s.pending_media_branch("s").unwrap());
    assert_eq!(s.recoverable_media_jobs().unwrap().len(), 1);
}

#[test]
fn same_turn_unknown_delivery_cannot_reserve_a_second_charge_for_the_same_request() {
    let s = Store::open_in_memory(1).unwrap();
    let mut j = job("g", "a");
    j.state["fingerprint"] = json!("fingerprint");
    assert!(s.reserve_media_job(&j, 0, 1000).unwrap());
    s.interrupt_media_submissions().unwrap();
    let mut repeat = job("g2", "new-call");
    repeat.state["fingerprint"] = json!("fingerprint");
    assert!(!s.reserve_media_job(&repeat, 0, 1000).unwrap());
}

#[test]
fn gateway_receipts_keep_unknown_api_cost_out_of_runway_credits_and_scope_observations_to_the_grant()
 {
    let store = Store::open_in_memory(1).unwrap();
    let mut j = job("api-one", "call");
    j.state = json!({"phase":"submitting","account":"grant","connection":"relay","billing":"api",
        "model":"pictures","tool":"GenerateImage","kind":"image"});
    assert!(store.reserve_media_job(&j, 0, 0).unwrap());
    assert!(!store.reserve_media_job(&j, 0, 0).unwrap());
    for (reason, status) in [
        ("unauthorized", "unauthorized"),
        ("taskOrModelUnavailable", "unsupported"),
        ("rateLimited", "temporarilyUnavailable"),
        ("deliveryUnknown", "unknown"),
    ] {
        j.state["phase"] = json!("failed");
        j.state["reason"] = json!(reason);
        assert!(store.advance_media_job(&mut j).unwrap());
        assert_eq!(
            store.media_outcomes("grant", 0).unwrap()[&("GenerateImage".into(), "pictures".into())],
            status
        );
    }
    assert!(store.media_outcomes("another-grant", 0).unwrap().is_empty());
    assert_eq!(store.media_credits_used(0).unwrap(), 0.);
    let usage = store.media_billing(None).unwrap().unwrap();
    assert_eq!(usage.api_attempts, Some(1));
    assert_eq!(usage.reported_credits, 0.);
}
