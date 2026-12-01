-- Session selection survives restart; authorization to execute an individual request does not.
CREATE TABLE environment_bindings (
    session_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES environment_workspaces(id),
    owner_revision INTEGER NOT NULL,
    environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
    revision INTEGER NOT NULL CHECK(revision>0),
    created_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER clear_disabled_environment AFTER UPDATE OF enabled,kind ON environments
WHEN NEW.enabled=0 OR NEW.kind<>OLD.kind
BEGIN
    UPDATE environment_bindings SET environment_id=NULL,revision=revision+1 WHERE environment_id=NEW.id;
    UPDATE environment_resources SET agent_access=0,revision=revision+1 WHERE environment_id=NEW.id;
END;
CREATE TABLE environment_operations (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, call_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, environment_id TEXT NOT NULL, resource_id TEXT NOT NULL,
    binding_revision INTEGER NOT NULL, config_revision INTEGER NOT NULL,
    operation TEXT NOT NULL, request_digest TEXT NOT NULL, risk INTEGER NOT NULL, decision TEXT NOT NULL,
    status TEXT NOT NULL, created_at INTEGER NOT NULL, duration_ms INTEGER, affected_rows INTEGER,
    UNIQUE(session_id,call_id)
) STRICT;
