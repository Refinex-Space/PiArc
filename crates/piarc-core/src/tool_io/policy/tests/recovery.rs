//! A new Host epoch and a new policy preflight cannot execute the same admitted command again.
use super::*;

async fn attempt(io: &ToolIo, peer: &Peer, request: &str) -> Result<Value, ErrorObject> {
    let cmd = "node count.cjs";
    let call = if request == "woken-delivery" {
        "model-renamed-call"
    } else {
        "same-effect"
    };
    let preflight =
        json!({"sessionId":SESSION,"toolCallId":call,"tool":"Bash","input":{"command":cmd}});
    let pre = io
        .dispatch(
            "policy/evaluate",
            preflight.as_object().unwrap().clone(),
            peer.clone(),
        )
        .await?;
    assert_eq!(pre["allowed"], true, "fresh preflight on this connection");
    io.dispatch("exec/run", json!({"sessionId":SESSION,"requestId":request,"command":cmd,"origin":{"tool":"Bash","toolCallId":call}}).as_object().unwrap().clone(),peer.clone()).await
}

#[tokio::test]
async fn dispatch_reconciles_across_connections_and_storage_reopen_before_launch() {
    let f = Fixture::new().await;
    std::fs::write(
        f.root.join("data/settings.json"),
        r#"{"permissions":{"allow":["Bash"]}}"#,
    )
    .unwrap();
    std::fs::write(
        f.work.join("count.cjs"),
        "require('node:fs').appendFileSync('counter.txt','applied\\n')",
    )
    .unwrap();
    f.io.turn_started(SESSION, "original");
    let first = attempt(&f.io, &f.peer, "delivery-1").await.unwrap();
    assert_eq!(first["exitCode"], 0);
    let count = || {
        std::fs::read_to_string(f.work.join("counter.txt"))
            .unwrap()
            .lines()
            .count()
    };
    assert_eq!(count(), 1);
    let (a, _a) = Peer::channel(32);
    let (b, _b) = Peer::channel(32);
    // Both callers re-evaluate; a per-connection grant alone cannot prevent a replay.
    let (left, right) = tokio::join!(
        attempt(&f.io, &a, "delivery-2"),
        attempt(&f.io, &b, "delivery-3")
    );
    assert_eq!(count(), 1, "only the original process executed");
    for reply in [left, right] {
        let error = reply.expect_err("duplicate blocked");
        if error.data.kind == ErrorKind::InvalidRequest {
            assert_eq!(
                error.data.details.unwrap()["recovery"]["attemptId"],
                first["verificationId"]
            );
        } else {
            assert_eq!(error.data.kind, ErrorKind::PermissionDenied);
        }
    }
    let dirs = f.storage.dirs().clone();
    let services = f.io.services().unwrap();
    // Simulate an unclean Core exit with an acknowledged owning prompt and an effect, while
    // the (real) process terminal record is already durable. The next Core has no live owner.
    f.storage
        .with(|s| s.track_effect_input(SESSION, "effectful-input", Some("original"), false))
        .unwrap()
        .unwrap();
    f.storage.close();
    let storage = Storage::open(dirs).unwrap();
    let io = ToolIo::new(ToolIoConfig::new(f.root.join("data"))).policy_services(Services {
        storage: storage.clone(),
        trust: TrustService::new(storage.clone()),
        snapshots: services.snapshots.clone(),
        hooks: None,
        review: Default::default(),
    });
    io.open_session(SESSION, &f.work, &f.work).unwrap();
    assert!(attempt(&io, &a, "cold-delivery").await.is_err());
    assert_eq!(
        count(),
        1,
        "cold Core cannot replay an old call without a new user turn"
    );
    io.turn_started(SESSION, "automatic-wake");
    let denied = attempt(&io, &a, "woken-delivery")
        .await
        .expect_err("wake can't replay the held effect");
    assert_eq!(
        denied.data.details.unwrap()["recovery"]["attemptId"],
        first["verificationId"]
    );
    assert_eq!(count(), 1);
    storage
        .with(|s| s.user_intent_changed(SESSION, "new-user-turn"))
        .unwrap()
        .unwrap();
    io.turn_started(SESSION, "new-user-turn");
    let fresh = attempt(&io, &a, "fresh-delivery").await.unwrap();
    assert_ne!(fresh["verificationId"], first["verificationId"]);
    assert_eq!(count(), 2, "a new turn may explicitly run a new operation");
    io.close_session(SESSION);
    storage.close();
}
