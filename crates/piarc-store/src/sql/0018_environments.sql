-- Environment authorization has its own identity. Reopening a removed workspace path
-- restores its sessions but must never restore its environment grants (ADR-0118).
CREATE TABLE environment_workspaces (
    id          TEXT PRIMARY KEY,
    path        TEXT NOT NULL REFERENCES workspaces(path),
    identity    TEXT NOT NULL,
    attached    INTEGER NOT NULL CHECK (attached IN (0, 1)),
    revision    INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
) STRICT;

CREATE UNIQUE INDEX environment_workspace_path ON environment_workspaces(path) WHERE attached = 1;
CREATE TRIGGER detach_environment_workspace AFTER UPDATE OF removed ON workspaces
WHEN NEW.removed = 1 AND OLD.removed = 0
BEGIN
    UPDATE environment_workspaces SET attached = 0, revision = revision + 1
        WHERE path = NEW.path AND attached = 1;
END;

CREATE TABLE environments (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES environment_workspaces(id),
    name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 96 AND name = trim(name)),
    kind         TEXT NOT NULL CHECK (kind IN ('local','development','test','staging','production','custom')),
    description  TEXT NOT NULL CHECK (length(description) <= 2048),
    enabled      INTEGER NOT NULL CHECK (enabled IN (0,1)),
    is_default   INTEGER NOT NULL CHECK (is_default IN (0,1) AND
                         (is_default = 0 OR (kind IN ('local','development') AND enabled = 1))),
    position     INTEGER NOT NULL,
    revision     INTEGER NOT NULL CHECK (revision > 0),
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    UNIQUE (workspace_id, name COLLATE NOCASE)
) STRICT;

CREATE UNIQUE INDEX default_environment ON environments(workspace_id) WHERE is_default = 1;
