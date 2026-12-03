CREATE TABLE workspace_preparations (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    session TEXT NOT NULL,
    turn TEXT NOT NULL,
    call TEXT NOT NULL,
    plan TEXT NOT NULL,
    UNIQUE(owner, session, turn, call)
);
CREATE INDEX preparation_by_owner ON workspace_preparations(owner);
