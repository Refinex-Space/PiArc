//! ADR-0118: path reuse, conflicting updates, and explicit reassociation.
use piarc_store::environments::{
    CatalogOutcome, EnvironmentCatalog, EnvironmentEdit, EnvironmentFields,
};
use piarc_store::{Store, WorkspaceRecord};

fn record(path: &str) -> WorkspaceRecord {
    WorkspaceRecord {
        path: path.into(),
        main_checkout: path.into(),
        display_name: "project".into(),
        last_opened_at: 1,
        default_model: None,
        default_mode: None,
    }
}

#[test]
fn replacing_or_removing_a_project_cannot_transfer_or_reactivate_its_catalog() {
    let mut db = Store::open_in_memory(1).unwrap();
    let a = record("old");
    let b = record("moved");
    db.upsert_workspace(&a).unwrap();
    db.upsert_workspace(&b).unwrap();
    let f = EnvironmentFields {
        name: "dev".into(),
        kind: "development".into(),
        description: String::new(),
        enabled: true,
        is_default: true,
        position: 0,
    };
    assert_eq!(
        db.edit_environment(
            "old",
            "inode-A",
            None,
            "owner",
            EnvironmentEdit::Create {
                id: "env",
                fields: &f
            },
            2
        )
        .unwrap(),
        CatalogOutcome::Saved
    );
    let EnvironmentCatalog::Ready {
        owner: Some(owner), ..
    } = db.environment_catalog("old", "inode-A").unwrap()
    else {
        panic!("catalog missing")
    };
    assert_eq!(
        db.edit_environment(
            "old",
            "inode-B",
            Some(&owner),
            "unused",
            EnvironmentEdit::Delete {
                id: "env",
                revision: 1
            },
            3
        )
        .unwrap(),
        CatalogOutcome::WorkspaceUnavailable
    );
    assert_eq!(
        db.environment_catalog("old", "inode-A").unwrap(),
        EnvironmentCatalog::Detached
    );
    let (_, detached) = db.detached_environment_owners().unwrap().pop().unwrap();
    assert!(
        !db.reassociate_environment_owner(&owner, "moved", "inode-A")
            .unwrap()
    );
    assert!(
        db.reassociate_environment_owner(&detached, "moved", "inode-A")
            .unwrap()
    );
    let EnvironmentCatalog::Ready {
        owner: Some(rebound),
        environments,
    } = db.environment_catalog("moved", "inode-A").unwrap()
    else {
        panic!("reassociation failed")
    };
    assert_eq!(environments.len(), 1);
    assert_eq!(environments[0].id, "env");
    assert_eq!(rebound.id, owner.id);
    assert!(rebound.revision > detached.revision);
    db.remove_workspace("moved", "project").unwrap();
    db.upsert_workspace(&b).unwrap();
    assert_eq!(
        db.environment_catalog("moved", "inode-A").unwrap(),
        EnvironmentCatalog::Detached
    );
}

#[test]
fn stale_updates_cannot_displace_the_default_and_production_cannot_be_the_default() {
    let mut db = Store::open_in_memory(1).unwrap();
    db.upsert_workspace(&record("project")).unwrap();
    let mut f = EnvironmentFields {
        name: "Production".into(),
        kind: "production".into(),
        description: String::new(),
        enabled: true,
        is_default: true,
        position: 0,
    };
    assert_eq!(
        db.edit_environment(
            "project",
            "identity",
            None,
            "unused",
            EnvironmentEdit::Create {
                id: "prod",
                fields: &f
            },
            2
        )
        .unwrap(),
        CatalogOutcome::Invalid
    );
    f.name = "Dev".into();
    f.kind = "development".into();
    db.edit_environment(
        "project",
        "identity",
        None,
        "owner",
        EnvironmentEdit::Create {
            id: "dev",
            fields: &f,
        },
        3,
    )
    .unwrap();
    let EnvironmentCatalog::Ready { owner, .. } =
        db.environment_catalog("project", "identity").unwrap()
    else {
        panic!("catalog missing")
    };
    f.name = "Second".into();
    assert_eq!(
        db.edit_environment(
            "project",
            "identity",
            owner.as_ref(),
            "unused",
            EnvironmentEdit::Update {
                id: "missing",
                revision: 1,
                fields: &f
            },
            4
        )
        .unwrap(),
        CatalogOutcome::Stale
    );
    let EnvironmentCatalog::Ready { environments, .. } =
        db.environment_catalog("project", "identity").unwrap()
    else {
        panic!("catalog missing")
    };
    assert!(environments[0].fields.is_default);
    assert_eq!(environments[0].revision, 1);
}

#[test]
fn changing_the_default_only_affects_future_sessions() {
    let mut store = Store::open_in_memory(1).unwrap();
    store.upsert_workspace(&record("checkout")).unwrap();
    let f = EnvironmentFields {
        name: "Dev".into(),
        kind: "development".into(),
        description: String::new(),
        enabled: true,
        is_default: true,
        position: 1,
    };
    store
        .initialize_environment_binding("before-setup", "checkout", 1)
        .unwrap();
    store
        .edit_environment(
            "checkout",
            "fingerprint",
            None,
            "project",
            EnvironmentEdit::Create {
                id: "dev",
                fields: &f,
            },
            2,
        )
        .unwrap();
    let EnvironmentCatalog::Ready {
        owner: Some(owner), ..
    } = store
        .environment_catalog("checkout", "fingerprint")
        .unwrap()
    else {
        panic!("missing owner")
    };
    store
        .initialize_environment_binding("open", "checkout", 3)
        .unwrap();
    let other = EnvironmentFields {
        name: "Second".into(),
        ..f
    };
    store
        .edit_environment(
            "checkout",
            "fingerprint",
            Some(&owner),
            "unused",
            EnvironmentEdit::Create {
                id: "next",
                fields: &other,
            },
            4,
        )
        .unwrap();
    assert_eq!(
        store
            .session_environment("before-setup", &owner)
            .unwrap()
            .environment,
        None
    );
    assert_eq!(
        store
            .session_environment("open", &owner)
            .unwrap()
            .environment
            .as_deref(),
        Some("dev")
    );
    store
        .initialize_environment_binding("fresh", "checkout", 5)
        .unwrap();
    assert_eq!(
        store
            .session_environment("fresh", &owner)
            .unwrap()
            .environment
            .as_deref(),
        Some("next")
    );
}
