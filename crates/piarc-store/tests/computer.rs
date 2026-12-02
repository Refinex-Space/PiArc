use piarc_store::{Store, computer::ComputerOperation};

#[test]
fn thr20_pending_input_is_reconciled_without_replay_or_a_fabricated_success() {
    let s = Store::open_in_memory(1).unwrap();
    for step in 0..3 {
        let op = ComputerOperation {
            session: "s",
            call: "call",
            step,
            kind: "clickElement",
            app: "app",
            window: "window",
            now: 1,
        };
        assert!(s.reserve_computer_operation(&op).unwrap());
        assert!(!s.reserve_computer_operation(&op).unwrap());
        if step > 0 {
            assert!(
                s.transition_computer_operation("s", "call", step, "reserved", "dispatching", 2)
                    .unwrap()
            );
        }
    }
    assert!(
        s.transition_computer_operation("s", "call", 2, "dispatching", "sent", 3)
            .unwrap()
    );
    s.recover_computer_operations(4).unwrap();
    let history = s.computer_history("s").unwrap();
    assert_eq!(
        history
            .iter()
            .map(|v| v["status"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["sent", "possiblySent", "notSent"]
    );
    assert!(
        !s.transition_computer_operation("s", "call", 1, "possiblySent", "dispatching", 5)
            .unwrap()
    );
    assert!(s.computer_history("other").unwrap().is_empty());
}
