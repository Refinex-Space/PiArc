-- Secret generations are immutable. A version is active only once a resource points at it.
-- An interrupted stage, replaced version, or deleted resource leaves a reclaimable row.
CREATE TABLE environment_secret_versions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    resource_id TEXT NOT NULL
) STRICT;

CREATE TABLE environment_resources (
    id TEXT PRIMARY KEY,
    environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 96),
    alias TEXT NOT NULL CHECK(length(alias) BETWEEN 1 AND 64),
    description TEXT NOT NULL CHECK(length(description)<=2048),
    kind TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    agent_access INTEGER NOT NULL CHECK(agent_access IN (0,1)),
    schema_version INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    config TEXT NOT NULL,
    secret_id TEXT UNIQUE REFERENCES environment_secret_versions(id),
    last_check TEXT,
    checked_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(environment_id,name COLLATE NOCASE),
    UNIQUE(environment_id,alias COLLATE NOCASE)
) STRICT;

CREATE TRIGGER detach_resource_access AFTER UPDATE OF attached ON environment_workspaces
WHEN NEW.attached = 0 AND OLD.attached = 1
BEGIN
    UPDATE environment_resources SET agent_access=0,revision=revision+1
    WHERE environment_id IN (SELECT id FROM environments WHERE workspace_id=NEW.id);
END;
