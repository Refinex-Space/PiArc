CREATE TABLE verification_evidence (
    attempt TEXT PRIMARY KEY,
    root_session TEXT NOT NULL,
    session TEXT NOT NULL,
    turn_id TEXT,
    call_id TEXT NOT NULL,
    running INTEGER NOT NULL,
    observation TEXT NOT NULL
);
CREATE INDEX verification_by_session ON verification_evidence(root_session, session, turn_id, call_id);
