use super::*;
use piarc_protocol::goal::{GoalBudget, GoalCriterion, GoalRequestParams, GoalTicket};
fn contract() -> GoalContract {
    GoalContract {
        objective: "Keep the API compatible".into(),
        constraints: "No deployment".into(),
        criteria: vec![GoalCriterion {
            id: "review".into(),
            text: "Review the result".into(),
            method: GoalMethod::Human,
            target: String::new(),
            platform: String::new(),
        }],
        budget: GoalBudget::default(),
    }
}
fn current(db: &Store) -> SessionGoal {
    db.session_goal("s").unwrap().unwrap()
}
fn user(db: &mut Store, action: &str, key: &str) -> Result<Value> {
    let g = current(db);
    command(
        db,
        "s",
        "workspace",
        "checkout",
        &json!({"action":action,"goalId":g.id,"version":g.version,"commandId":key}),
        125,
    )
}
fn draft(db: &mut Store) {
    command(
        db,
        "s",
        "workspace",
        "checkout",
        &json!({"action":"draft","contract":contract(),"commandId":"create"}),
        100,
    )
    .unwrap();
}
fn ticket(db: &mut Store) -> GoalTicket {
    let mut g = current(db);
    let old = g.version;
    assert!(admit(&mut g, 130).unwrap());
    save(db, &g, Some(old), None, false).unwrap();
    GoalTicket {
        session_id: g.session_id,
        goal_id: g.id,
        revision: g.revision,
        turn_id: g.turn_id.unwrap(),
    }
}
fn reservation(t: GoalTicket, id: &str, reserved: u32) -> GoalRequestParams {
    GoalRequestParams {
        caller: None,
        ticket: t,
        request_id: id.into(),
        reserved,
        metered: false,
        tool: None,
        usage: None,
        model: None,
        token_bound: reserved,
        used: None,
    }
}
#[test]
fn the_same_client_command_returns_its_original_receipt_after_edit_and_clear() {
    let mut db = Store::open_in_memory(0).unwrap();
    draft(&mut db);
    let g = current(&db);
    let first = json!({"action":"start","goalId":g.id,"version":g.version,"commandId":"req1"});
    let receipt = command(&mut db, "s", "workspace", "checkout", &first, 110).unwrap();
    user(&mut db, "pause", "req2").unwrap();
    user(&mut db, "clear", "req3").unwrap();
    assert_eq!(
        command(&mut db, "s", "workspace", "checkout", &first, 150).unwrap(),
        receipt
    );
    assert!(db.session_goal("s").unwrap().is_none());
    let mut other = first;
    other["action"] = json!("resume");
    assert!(command(&mut db, "s", "workspace", "checkout", &other, 200).is_err());
}
#[test]
fn model_reservations_are_fenced_and_stale_settlement_only_accounts_the_original_request() {
    let mut db = Store::open_in_memory(0).unwrap();
    draft(&mut db);
    user(&mut db, "start", "start").unwrap();
    let t = ticket(&mut db);
    let mut req = reservation(t.clone(), "r", 100);
    assert!(db.goal_request(&req, None, None, 130).unwrap());
    assert!(!db.goal_request(&req, None, None, 130).unwrap());
    let pause = user(&mut db, "pause", "pause").unwrap();
    assert_eq!(pause["reservedTokens"], 100);
    assert!(
        !db.goal_request(&reservation(t, "other", 1), None, None, 131)
            .unwrap()
    );
    req.used = Some(37);
    assert!(db.goal_request(&req, None, None, 132).unwrap());
    assert!(db.goal_request(&req, None, None, 133).unwrap());
    let g = current(&db);
    assert_eq!(
        (g.status, g.requests, g.tokens, g.reserved_tokens),
        (Status::Paused, 1, 37, 0)
    );
}
#[test]
fn no_progress_clock_limits_and_exhaustion_never_authorize_a_paid_call() {
    let mut g = new_goal("s", "ws", "dir", contract(), 0).unwrap();
    g.started_at = Some(100);
    g.status = Status::Active;
    for (turns, tokens, empty, now, stop) in [
        (12, 0, 0, 120, Status::BudgetLimited),
        (0, 40000, 0, 120, Status::BudgetLimited),
        (0, 0, 3, 120, Status::Blocked),
        (0, 0, 0, 2_700_100, Status::BudgetLimited),
    ] {
        let mut state = g.clone();
        state.turns = turns;
        state.tokens = tokens;
        state.empty_turns = empty;
        assert!(!admit(&mut state, now).unwrap());
        assert_eq!(state.status, stop);
        assert_eq!(state.requests, 0);
    }
}
#[test]
fn uncertain_delivery_survives_restart_and_explicit_reconciliation_does_not_charge_twice() {
    let mut db = Store::open_in_memory(0).unwrap();
    draft(&mut db);
    user(&mut db, "start", "start").unwrap();
    let t = ticket(&mut db);
    let mut req = reservation(t, "pending", 1);
    req.metered = true;
    assert!(db.goal_request(&req, None, None, 141).unwrap());
    db.interrupt_goals(142).unwrap();
    assert_eq!(current(&db).status, Status::Interrupted);
    assert!(user(&mut db, "resume", "refused").is_err());
    user(&mut db, "acknowledgeUsage", "ack").unwrap();
    assert_eq!(current(&db).unconfirmed_tokens, 40000);
    assert_eq!(current(&db).tokens, 0);
    req.used = Some(230);
    db.goal_request(&req, None, None, 144).unwrap();
    assert_eq!(current(&db).unconfirmed_tokens, 0);
    assert_eq!(current(&db).tokens, 230);
    user(&mut db, "resume", "resume").unwrap();
}
#[test]
fn unpriced_or_oversize_requests_and_foreign_tickets_are_refused_before_dispatch() {
    for strict in [true, false] {
        let mut db = Store::open_in_memory(0).unwrap();
        draft(&mut db);
        let mut g = current(&db);
        g.contract.budget.strict_tokens = strict;
        g.contract.budget.max_cost_micros = Some(100);
        let old = g.version;
        g.version += 1;
        save(&mut db, &g, Some(old), None, true).unwrap();
        user(&mut db, "start", "start").unwrap();
        let t = ticket(&mut db);
        let mut req = reservation(t, "r", 1);
        req.ticket.session_id = "someone-else".into();
        assert!(!db.goal_request(&req, Some(1), None, 140).unwrap());
        req.ticket.session_id = "s".into();
        req.metered = !strict;
        req.reserved = if strict { 40001 } else { 1 };
        assert!(!db.goal_request(&req, None, None, 140).unwrap());
        assert_eq!(current(&db).requests, 0);
        assert_eq!(current(&db).status, Status::BudgetLimited);
    }
}
#[test]
fn tools_have_a_distinct_cap_and_media_jobs_cannot_spend_an_unapproved_goal_allowance() {
    use piarc_store::media_jobs::MediaJob;
    let mut db = Store::open_in_memory(0).unwrap();
    draft(&mut db);
    user(&mut db, "start", "start").unwrap();
    let t = ticket(&mut db);
    assert!(
        db.goal_tool_permit(&t, "create", "GenerateImage", "s", 132)
            .unwrap()
    );
    let media = MediaJob {
        id: "job".into(),
        session: "s".into(),
        turn: t.turn_id.clone(),
        call: "create".into(),
        created: 134,
        revision: 0,
        state: json!({"billing":"api","connection":"custom","reservedCredits":null}),
    };
    assert!(!db.reserve_media_job(&media, 0, 100).unwrap());
    assert_eq!(current(&db).reason, "mediaBudget");
    let mut other = Store::open_in_memory(0).unwrap();
    draft(&mut other);
    user(&mut other, "start", "start").unwrap();
    let t = ticket(&mut other);
    for i in 0..120 {
        assert!(
            other
                .goal_tool_permit(&t, &format!("call-{i}"), "Read", "s", 150)
                .unwrap()
        );
    }
    assert!(
        !other
            .goal_tool_permit(&t, "extra", "Write", "s", 151)
            .unwrap()
    );
    assert_eq!(current(&other).tool_calls, 120);
}

#[test]
fn user_control_matrix_requires_the_matching_state_identity_and_revision() {
    let states = [
        Status::Draft,
        Status::Active,
        Status::Paused,
        Status::Blocked,
        Status::AwaitingApproval,
        Status::AwaitingUserInput,
        Status::AwaitingReview,
        Status::BudgetLimited,
        Status::Completed,
        Status::Cancelled,
        Status::Interrupted,
    ];
    let mut checked = 0;
    for status in states {
        for action in [
            "start",
            "resume",
            "pause",
            "edit",
            "review",
            "cancel",
            "clear",
            "acceptProposal",
            "acknowledgeUsage",
            "setCompleted",
        ] {
            let mut db = Store::open_in_memory(0).unwrap();
            let mut g = new_goal("s", "workspace", "checkout", contract(), 100).unwrap();
            g.status = status;
            g.started_at = Some(100);
            g.tokens = 7;
            g.turns = 1;
            g.requests = 1;
            save(&mut db, &g, None, None, true).unwrap();
            let request = json!({"action":action,"commandId":"click","goalId":g.id,"version":1,"contract":g.contract,"criteria":["review"]});
            let expected = match action {
                "start" => status == Status::Draft,
                "resume" => matches!(
                    status,
                    Status::Paused
                        | Status::Blocked
                        | Status::Interrupted
                        | Status::BudgetLimited
                        | Status::AwaitingUserInput
                ),
                "pause" => !matches!(
                    status,
                    Status::Cancelled | Status::Completed | Status::Draft
                ),
                "edit" => status != Status::Cancelled,
                "review" => status == Status::AwaitingReview,
                "cancel" => !matches!(status, Status::Completed | Status::Cancelled),
                "clear" => true,
                _ => false,
            };
            let result = command(&mut db, "s", "workspace", "checkout", &request, 125);
            assert_eq!(result.is_ok(), expected, "{status:?} / {action}");
            if expected && action != "clear" {
                let next = current(&db);
                assert_eq!(next.tokens, 7);
                assert_eq!(next.original_objective, g.original_objective);
                assert!(next.version > g.version);
            }
            if !expected {
                assert_eq!(current(&db), g);
            }
            checked += 1;
        }
    }
    assert_eq!(checked, 110);
}

#[test]
fn a_visible_pause_survives_intervening_accounting_but_cannot_pause_another_revision() {
    let mut db = Store::open_in_memory(0).unwrap();
    draft(&mut db);
    user(&mut db, "start", "start").unwrap();
    let ticket = ticket(&mut db);
    let shown = current(&db);
    let p = reservation(ticket, "inflight", 200);
    db.goal_request(&p, None, None, 150).unwrap();
    assert_ne!(current(&db).version, shown.version);
    let pause = json!({"action":"pause","commandId":"gesture","goalId":shown.id,"version":shown.version,"revision":shown.revision});
    assert_eq!(
        command(&mut db, "s", "workspace", "checkout", &pause, 151).unwrap()["status"],
        "paused"
    );
    let g = current(&db);
    command(&mut db,"s","workspace","checkout",&json!({"action":"edit","commandId":"change","goalId":g.id,"version":g.version,"contract":contract()}),152).unwrap();
    let mut stale = pause;
    stale["commandId"] = json!("later");
    assert!(command(&mut db, "s", "workspace", "checkout", &stale, 153).is_err());
}
#[test]
fn natural_language_patches_keep_unspecified_verification_and_spending_limits() {
    let initial = contract();
    let input = json!({"patch":{"constraints":"Do not merge","budget":{"minutes":10},"addCriteria":[{"id":"windows","method":"nodeTest","text":"Windows run","target":"node --test auth.cjs","platform":"windows/x86_64"}]}});
    let updated = revision_contract(&initial, input.as_object().unwrap()).unwrap();
    assert_eq!(updated.objective, initial.objective);
    assert_eq!(updated.criteria[0], initial.criteria[0]);
    assert_eq!(updated.budget.tokens, initial.budget.tokens);
    assert_eq!(updated.budget.minutes, 10);
    assert!(
        revision_contract(
            &initial,
            json!({"patch":{"status":"completed"}}).as_object().unwrap()
        )
        .is_err()
    );
}
