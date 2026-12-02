CREATE TABLE computer_operations (
    session_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    step INTEGER NOT NULL CHECK(step >= 0),
    operation TEXT NOT NULL,
    app_id TEXT NOT NULL,
    window_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('reserved','dispatching','notSent','possiblySent','sent','confirmed','unsupported')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(session_id, call_id, step)
) STRICT;
CREATE INDEX computer_operation_history ON computer_operations(session_id, created_at DESC);
