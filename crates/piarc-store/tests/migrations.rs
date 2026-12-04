//! T13-A01: migrations on an empty and on a migrated database, twice each; a failing migration
//! rolls back completely.

mod support;

use piarc_store::{Error, MIGRATIONS, Migration, Store, migrate};
use rusqlite::Connection;
use support::TempDir;

fn tables(path: &std::path::Path) -> Vec<String> {
    let conn = Connection::open(path).expect("open");
    let mut statement = conn
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .expect("query");
    statement
        .query_map([], |row| row.get(0))
        .expect("rows")
        .collect::<rusqlite::Result<_>>()
        .expect("names")
}

const EXPECTED_TABLES: [&str; 52] = [
    "audit_events",
    "automation_attempts",
    "automation_proposals",
    "automation_request_usage",
    "automation_requests",
    "automation_revisions",
    "automation_runs",
    "automations",
    "background_tasks",
    "browser_imports",
    "checkout_nodes",
    "checkpoint_files",
    "checkpoint_sessions",
    "checkpoints",
    "computer_operations",
    "environment_bindings",
    "environment_operations",
    "environment_resources",
    "environment_secret_versions",
    "environment_workspaces",
    "environments",
    "goal_commands",
    "goal_events",
    "goal_requests",
    "goal_tools",
    "hook_worktrees",
    "market_packages",
    "market_sync",
    "mcp_servers",
    "media_credit_ledger",
    "media_jobs",
    "memory_imports",
    "model_prices",
    "packages",
    "project_trust",
    "recovery_stops",
    "schema_migrations",
    "session_files",
    "session_fts",
    "session_fts_config",
    "session_fts_data",
    "session_fts_docsize",
    "session_fts_idx",
    "session_goals",
    "session_text",
    "sessions",
    "sqlite_sequence",
    "uncertain_inputs",
    "usage_records",
    "verification_evidence",
    "workspace_preparations",
    "workspaces",
];

#[test]
fn migrating_twice_from_empty_and_from_migrated_gives_the_same_schema() {
    let dir = TempDir::new("migrations");
    let path = dir.path().join("core.sqlite");

    let first = Store::open(&path, 1000).expect("empty database migrates");
    let ledger = vec![
        (1, "initial".to_owned()),
        (2, "session_titles".to_owned()),
        (3, "memory_imports".to_owned()),
        (4, "session_file_stamp".to_owned()),
        (5, "checkpoints".to_owned()),
        (6, "subagents".to_owned()),
        (7, "background_tasks".to_owned()),
        (8, "worktrees_and_search".to_owned()),
        (9, "mcp_servers".to_owned()),
        (10, "packages".to_owned()),
        (11, "usage".to_owned()),
        (12, "hook_worktrees".to_owned()),
        (13, "ephemeral_usage".to_owned()),
        (14, "browser_imports".to_owned()),
        (15, "removed_workspaces".to_owned()),
        (16, "market".to_owned()),
        (17, "session_auto_titles".to_owned()),
        (18, "environments".to_owned()),
        (19, "environment_resources".to_owned()),
        (20, "environment_sessions".to_owned()),
        (21, "computer_operations".to_owned()),
        (22, "verification_evidence".to_owned()),
        (23, "recovery".to_owned()),
        (24, "workspace_preparations".to_owned()),
        (25, "checkout_nodes".to_owned()),
        (26, "media_jobs".to_owned()),
        (27, "automations".to_owned()),
        (28, "automation_delivery".to_owned()),
        (29, "session_goals".to_owned()),
    ];
    assert_eq!(first.migrations().expect("ledger"), ledger);
    drop(first);
    let schema_after_first = tables(&path);
    let expected: Vec<String> = EXPECTED_TABLES.iter().map(|t| (*t).to_owned()).collect();
    assert_eq!(schema_after_first, expected);

    // Opening an already migrated database applies nothing and keeps the ledger as it was.
    for _ in 0..2 {
        let again = Store::open(&path, 2000).expect("migrated database opens");
        assert_eq!(again.schema_version().expect("version"), 29);
        assert_eq!(again.migrations().expect("ledger"), ledger);
        drop(again);
        assert_eq!(tables(&path), schema_after_first);
    }
    let conn = Connection::open(&path).expect("open");
    let applied_at: i64 = conn
        .query_row(
            "SELECT applied_at FROM schema_migrations WHERE version = 1",
            [],
            |r| r.get(0),
        )
        .expect("row");
    assert_eq!(applied_at, 1000, "the first run's time is kept");

    // A second empty database migrated twice ends with the same schema.
    let other = dir.path().join("other.sqlite");
    let mut conn = Connection::open(&other).expect("open");
    assert_eq!(
        migrate::apply(&mut conn, MIGRATIONS, 5).expect("first"),
        vec![
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
            25, 26, 27, 28, 29
        ]
    );
    assert_eq!(
        migrate::apply(&mut conn, MIGRATIONS, 6).expect("second"),
        Vec::<u32>::new()
    );
    drop(conn);
    assert_eq!(tables(&other), schema_after_first);
}

const FAILING: Migration = Migration {
    version: 2,
    name: "half-applied",
    // The first statement succeeds, the second fails: nothing of it may remain.
    sql: "CREATE TABLE added_by_two (x INTEGER) STRICT;
          ALTER TABLE sessions ADD COLUMN extra TEXT;
          INSERT INTO no_such_table VALUES (1);",
};

#[test]
fn a_failing_migration_rolls_back_and_the_database_stays_at_the_previous_version() {
    let dir = TempDir::new("failing migration");
    let path = dir.path().join("core.sqlite");
    Store::open_with(&path, &MIGRATIONS[..1], 1000).expect("version 1");
    let before = tables(&path);

    let migrations = [MIGRATIONS[0], FAILING];
    for _ in 0..2 {
        let error = Store::open_with(&path, &migrations, 2000).expect_err("version 2 fails");
        match &error {
            Error::Migration { version, name, .. } => {
                assert_eq!((*version, *name), (2, "half-applied"));
            }
            other => panic!("unexpected error {other:?}"),
        }
        assert_eq!(tables(&path), before, "no table of version 2 remains");
        let conn = Connection::open(&path).expect("open");
        let columns: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('sessions')")
            .expect("query")
            .query_map([], |r| r.get(0))
            .expect("rows")
            .collect::<rusqlite::Result<_>>()
            .expect("names");
        assert!(
            !columns.contains(&"extra".to_owned()),
            "the column change was rolled back"
        );
        let versions: Vec<i64> = conn
            .prepare("SELECT version FROM schema_migrations ORDER BY version")
            .expect("query")
            .query_map([], |r| r.get(0))
            .expect("rows")
            .collect::<rusqlite::Result<_>>()
            .expect("versions");
        assert_eq!(versions, vec![1]);
    }

    // The same failure on an empty database keeps version 1, which succeeded first.
    let fresh = dir.path().join("fresh.sqlite");
    Store::open_with(&fresh, &migrations, 3000).expect_err("version 2 fails");
    let store = Store::open_with(&fresh, &MIGRATIONS[..1], 4000).expect("version 1 is complete");
    assert_eq!(store.schema_version().expect("version"), 1);
}

#[test]
fn a_database_from_a_newer_build_is_refused() {
    let dir = TempDir::new("newer");
    let path = dir.path().join("core.sqlite");
    let newer = [
        MIGRATIONS[0],
        MIGRATIONS[1],
        MIGRATIONS[2],
        MIGRATIONS[3],
        MIGRATIONS[4],
        MIGRATIONS[5],
        MIGRATIONS[6],
        MIGRATIONS[7],
        MIGRATIONS[8],
        MIGRATIONS[9],
        MIGRATIONS[10],
        MIGRATIONS[11],
        MIGRATIONS[12],
        MIGRATIONS[13],
        MIGRATIONS[14],
        MIGRATIONS[15],
        MIGRATIONS[16],
        MIGRATIONS[17],
        MIGRATIONS[18],
        MIGRATIONS[19],
        MIGRATIONS[20],
        MIGRATIONS[21],
        MIGRATIONS[22],
        MIGRATIONS[23],
        MIGRATIONS[24],
        MIGRATIONS[25],
        MIGRATIONS[26],
        MIGRATIONS[27],
        MIGRATIONS[28],
        Migration {
            version: 30,
            name: "future",
            sql: "CREATE TABLE future (x INTEGER) STRICT;",
        },
    ];
    Store::open_with(&path, &newer, 1).expect("newer build migrates");
    let error = Store::open(&path, 2).expect_err("this build does not know version 30");
    assert!(
        matches!(
            error,
            Error::SchemaTooNew {
                found: 30,
                known: 29
            }
        ),
        "{error:?}"
    );
}

#[test]
fn permanent_memory_consent_is_exact_and_survives_reopening() {
    let dir = TempDir::new("memory-consent");
    let path = dir.path().join("core.sqlite");
    let db = Store::open(&path, 1).unwrap();
    db.allow_memory_import("workspace-a", "target-a").unwrap();
    drop(db);
    let db = Store::open(&path, 2).unwrap();
    assert!(db.allows_memory_import("workspace-a", "target-a").unwrap());
    assert!(!db.allows_memory_import("workspace-b", "target-a").unwrap());
    assert!(!db.allows_memory_import("workspace-a", "target-b").unwrap());
}
