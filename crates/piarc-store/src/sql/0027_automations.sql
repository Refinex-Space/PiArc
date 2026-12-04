-- Core-owned user state. Session index rebuilds and worktree cleanup never delete these rows.
CREATE TABLE automations (
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, identity TEXT NOT NULL,
 revision INTEGER NOT NULL, generation INTEGER NOT NULL, starts INTEGER NOT NULL DEFAULT 0,
 status TEXT NOT NULL CHECK(status IN ('active','paused','completed','expired','archived','disabled')),
 next_at INTEGER, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX automations_due ON automations(next_at,id) WHERE status='active' AND next_at IS NOT NULL;
CREATE INDEX automations_workspace ON automations(workspace,id);
CREATE TABLE automation_revisions (
 automation TEXT NOT NULL REFERENCES automations(id), revision INTEGER NOT NULL, at INTEGER NOT NULL,
 spec TEXT NOT NULL CHECK(json_valid(spec)), PRIMARY KEY(automation,revision)
) STRICT;
-- Skipped and coalesced occurrences share the history projection with dispatchable runs.
CREATE TABLE automation_runs (
 id TEXT PRIMARY KEY, automation TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL,
 occurrence TEXT NOT NULL UNIQUE, trigger TEXT NOT NULL, scheduled_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
 finished_at INTEGER, status TEXT NOT NULL CHECK(status IN
 ('queued','preparing','dispatching','running','waitingForApproval','succeeded','failed','cancelled','skipped','needsAttention')),
 session TEXT, turn TEXT, fence INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
 ready_at INTEGER NOT NULL, summary TEXT, outcome TEXT, evidence TEXT, checkpoint TEXT, inbox INTEGER NOT NULL DEFAULT 0,
 unread INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(automation,revision) REFERENCES automation_revisions(automation,revision)
) STRICT;
CREATE INDEX automation_history ON automation_runs(created_at DESC,id DESC);
CREATE INDEX automation_task_history ON automation_runs(automation,created_at DESC,id DESC);
CREATE INDEX automation_ready ON automation_runs(ready_at,id) WHERE status='queued';
CREATE INDEX automation_inbox ON automation_runs(created_at DESC,id DESC) WHERE inbox=1;
CREATE UNIQUE INDEX automation_one_running ON automation_runs(automation)
 WHERE status IN ('preparing','dispatching','running','waitingForApproval');
CREATE TABLE automation_requests (
 request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL CHECK(json_valid(response))
) STRICT;
