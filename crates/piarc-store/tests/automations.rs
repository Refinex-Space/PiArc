//! File-backed conflicting callers and crash boundaries, with no provider or wall-clock sleeps.
mod support;
use piarc_protocol::automation::AutomationSpec;
use piarc_store::{
    Store,
    automations::{Change, Ledger},
};
use serde_json::json;
fn model() -> piarc_protocol::session::ModelRef {
    piarc_protocol::session::ModelRef {
        provider: "fixture".into(),
        id: "small".into(),
    }
}
fn spec() -> AutomationSpec {
    serde_json::from_value(json!({"title":"review","prompt":"review a local fixture","workspace":"fixture","target":{"kind":"standalone","worktree":false},"schedule":{"start":"2026-12-04T09:00","timezone":"Asia/Shanghai","trigger":{"kind":"interval","minutes":5}},"end":{},"permission":"readOnly","notify":"findings","overlap":"coalesce","misfire":"skip","budget":{"requests":2,"toolCalls":4,"timeoutMinutes":1}})).unwrap()
}
fn setup(name: &str) -> (support::TempDir, Ledger) {
    let dir = support::TempDir::new(name);
    let path = dir.path().join("core.sqlite");
    drop(Store::open(&path, 0).unwrap());
    (dir, Ledger::open(&path).unwrap())
}
fn create(db: &mut Ledger, s: &AutomationSpec) {
    db.change(
        "request-1",
        "digest",
        0,
        Change::Create {
            id: "a",
            spec: s,
            identity: "binding",
            next: 10,
        },
    )
    .unwrap();
}
#[test]
fn duplicate_mutations_are_idempotent_and_stale_edits_cannot_replace_history() {
    let (_dir, mut db) = setup("automation-revisions");
    let mut s = spec();
    create(&mut db, &s);
    create(&mut db, &s);
    assert_eq!(db.list(None, "", 50).unwrap().len(), 1);
    db.change(
        "extra-run",
        "manual",
        1,
        Change::RunNow {
            id: "a",
            revision: 1,
            run_id: "manual",
        },
    )
    .unwrap();
    s.title = "edited".into();
    db.change(
        "edit-1",
        "patch",
        2,
        Change::Edit {
            identity: "binding",
            id: "a",
            revision: 1,
            spec: &s,
            next: Some(10),
            reschedule: false,
        },
    )
    .unwrap();
    assert!(
        db.change(
            "edit-2",
            "patch",
            3,
            Change::Edit {
                identity: "binding",
                id: "a",
                revision: 1,
                spec: &s,
                next: Some(10),
                reschedule: false
            }
        )
        .is_err()
    );
    assert!(db.receipt("request-1", "different").is_err());
    let history = db.get_run("manual").unwrap();
    assert_eq!(history.snapshot.title, "review");
    assert_eq!(history.status, "cancelled");
    db.change(
        "archive-1",
        "archive",
        4,
        Change::Status {
            id: "a",
            revision: 2,
            status: "archived",
            next: None,
        },
    )
    .unwrap();
    assert!(db.list(None, "", 50).unwrap().is_empty());
    assert_eq!(db.get_run("manual").unwrap().revision, 1);
}
#[test]
fn independent_connections_materialize_and_claim_one_due_instant() {
    let (dir, mut db) = setup("automation-claims");
    create(&mut db, &spec());
    let observed = db.due(10).unwrap().pop().unwrap();
    let mut other = Ledger::open(&dir.path().join("core.sqlite")).unwrap();
    std::thread::scope(|scope| {
        let copy = observed.clone();
        let a = scope.spawn(|| {
            db.schedule(&observed, &[("one".into(), 10, false)], Some(20), 10)
                .unwrap()
        });
        let b = scope.spawn(move || {
            other
                .schedule(&copy, &[("two".into(), 10, false)], Some(20), 10)
                .unwrap()
        });
        assert_ne!(a.join().unwrap(), b.join().unwrap());
    });
    let queued = db.queued(10).unwrap();
    assert_eq!(queued.len(), 1);
    let id = &queued[0].id;
    let fence = db.claim(id, 10).unwrap().unwrap();
    assert_eq!(db.claim(id, 10).unwrap(), None);
    assert!(db.dispatch(id, fence, "s", "turn").unwrap());
    assert!(
        !db.admit_request(id, fence - 1, "turn", &model(), 10, 1)
            .unwrap()
    );
    assert!(
        db.admit_request(id, fence, "turn", &model(), 10, 1)
            .unwrap()
    );
    assert!(
        !db.admit_request(id, fence, "turn", &model(), 10, 1)
            .unwrap()
    );
    drop(db);
    let mut reopened = Ledger::open(&dir.path().join("core.sqlite")).unwrap();
    reopened.recover(12).unwrap();
    assert_eq!(reopened.get_run(id).unwrap().status, "needsAttention");
    assert!(reopened.queued(1000).unwrap().is_empty());
    assert!(
        !reopened
            .finish(
                id,
                fence,
                "succeeded",
                "late answer",
                piarc_store::automations::ResultPolicy {
                    inbox: true,
                    stop: false
                },
                20
            )
            .unwrap()
    );
    assert_eq!(
        reopened
            .history(None, None, true, (i64::MAX, "~"), 10)
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn pausing_and_cancelling_have_different_effects_and_read_preserves_history() {
    let (_dir, mut db) = setup("automation-pause");
    create(&mut db, &spec());
    db.change(
        "run-1234",
        "run",
        0,
        Change::RunNow {
            id: "a",
            revision: 1,
            run_id: "r",
        },
    )
    .unwrap();
    let f = db.claim("r", 0).unwrap().unwrap();
    assert!(db.dispatch("r", f, "s", "t").unwrap());
    db.change(
        "pause-123",
        "pause",
        1,
        Change::Status {
            id: "a",
            revision: 1,
            status: "paused",
            next: None,
        },
    )
    .unwrap();
    assert!(db.admit_request("r", f, "t", &model(), 10, 2).unwrap());
    db.change("cancel-123", "cancel", 2, Change::Cancel { run_id: "r" })
        .unwrap();
    assert!(!db.admit_request("r", f, "t", &model(), 10, 2).unwrap());
    assert_eq!(db.get("a").unwrap().starts, 1);
    assert_eq!(db.get_run("r").unwrap().status, "cancelled");
}

#[test]
fn approval_batch_and_request_limits_are_atomic() {
    let (_dir, mut db) = setup("automation-bounds");
    let mut s = spec();
    s.budget.daily_requests = Some(1);
    create(&mut db, &s);
    db.change(
        "create-two",
        "two",
        0,
        Change::Create {
            id: "b",
            spec: &s,
            identity: "bind",
            next: 10,
        },
    )
    .unwrap();
    let stale = [("a".into(), 1), ("b".into(), 2)];
    assert!(
        db.pause_many("fixture", &stale, "stale-batch", "hash", 0)
            .is_err()
    );
    assert_eq!(db.get("a").unwrap().status, "active");
    let targets = [("a".into(), 1), ("b".into(), 1)];
    db.pause_many("fixture", &targets, "good-batch", "good", 0)
        .unwrap();
    assert_eq!(db.get("a").unwrap().status, "paused");
    for (time, id, expected) in [
        (10, "first", true),
        (20, "next", false),
        (86400020, "tomorrow", true),
    ] {
        db.change(
            &format!("manual-{id}"),
            id,
            time,
            Change::RunNow {
                id: "a",
                revision: 2,
                run_id: id,
            },
        )
        .unwrap();
        let f = db.claim(id, time).unwrap().unwrap();
        assert!(db.dispatch(id, f, "s", "t").unwrap());
        assert_eq!(
            db.admit_request(id, f, "t", &model(), time, 2).unwrap(),
            expected
        );
        if expected {
            assert!(db.waiting(id, f, true, time).unwrap());
            assert_eq!(db.get_run(id).unwrap().status, "waitingForApproval");
            assert!(db.waiting(id, f, false, time).unwrap());
        }
        db.finish(
            id,
            f,
            "succeeded",
            "read",
            piarc_store::automations::ResultPolicy {
                inbox: false,
                stop: false,
            },
            time + 1,
        )
        .unwrap();
    }
}
#[test]
fn preview_database_keeps_rows_and_allows_new_receipts_after_upgrade() {
    let tmp = support::TempDir::new("automation-preview-migration");
    let path = tmp.path().join("core.sqlite");
    drop(Store::open_with(&path, &piarc_store::MIGRATIONS[..27], 1).unwrap());
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("ALTER TABLE automation_runs ADD COLUMN started_at INTEGER;
 CREATE TABLE automation_proposals(id TEXT PRIMARY KEY,workspace TEXT NOT NULL,session TEXT NOT NULL,expires INTEGER NOT NULL,command TEXT NOT NULL) STRICT;
 INSERT INTO automation_proposals VALUES('legacy','fixture','s',999999,'{}');").unwrap();
    drop(conn);
    drop(Store::open(&path, 2).unwrap());
    let mut ledger = Ledger::open(&path).unwrap();
    ledger
        .propose(
            "new",
            "fixture",
            "s",
            "tool-call",
            &json!({"action":"create"}),
            100,
        )
        .unwrap();
    assert_eq!(
        ledger.card("s", "tool-call", 101).unwrap()["state"],
        "pending"
    );
    assert!(ledger.proposal("legacy", 101).is_err());
}
#[test]
fn thousand_definitions_and_hundred_thousand_runs_use_indexed_pages() {
    let (tmp, db) = setup("automation-size");
    let conn = rusqlite::Connection::open(tmp.path().join("core.sqlite")).unwrap();
    conn.execute_batch("BEGIN; WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
 INSERT INTO automations(id,workspace,identity,revision,generation,status,next_at,created_at) SELECT printf('a%04d',i),'fixture','binding',1,1,'active',i*1000,0 FROM n;").unwrap();
    conn.execute(
        "INSERT INTO automation_revisions SELECT id,1,0,?1 FROM automations",
        [serde_json::to_string(&spec()).unwrap()],
    )
    .unwrap();
    conn.execute_batch("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
 INSERT INTO automation_runs(id,automation,revision,generation,occurrence,trigger,scheduled_at,created_at,finished_at,status,ready_at)
 SELECT printf('r%06d',i),printf('a%04d',(i-1)%1000+1),1,1,printf('key%d',i),'schedule',i,i,i+1,'succeeded',i FROM n;COMMIT;").unwrap();
    let plan=conn.prepare("EXPLAIN QUERY PLAN SELECT next_at,id FROM automations WHERE status='active' AND next_at<=5000 ORDER BY next_at,id LIMIT 32").unwrap().query_map([],|r|r.get::<_,String>(3)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap().join(" ");
    assert!(plan.contains("automations_due"), "{plan}");
    let at = std::time::Instant::now();
    for _ in 0..25 {
        assert_eq!(db.due(5000).unwrap().len(), 5);
        assert_eq!(db.list(None, "", 50).unwrap().len(), 50);
        let p = db.history(None, None, false, (i64::MAX, "~"), 50).unwrap();
        assert_eq!(p.len(), 50);
        let last = p.last().unwrap();
        assert_eq!(
            db.history(None, None, false, (last.created_at, &last.id), 50)
                .unwrap()
                .len(),
            50
        );
    }
    println!(
        "25 batches of due/first-definition-page/first-two-history-pages: {:?}; {plan}",
        at.elapsed()
    );
}
