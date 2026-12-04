-- Delivery and spending metadata. Older local development databases can already contain
-- some of the columns; apply_one normalizes them transactionally before these indexes.
CREATE TABLE IF NOT EXISTS automation_proposals (
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, session TEXT NOT NULL, call_id TEXT,
 expires INTEGER NOT NULL, command TEXT NOT NULL CHECK(json_valid(command))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS automation_proposal_call ON automation_proposals(session,call_id);
CREATE INDEX IF NOT EXISTS automation_proposal_expiry ON automation_proposals(expires);
CREATE INDEX IF NOT EXISTS automation_notice_key ON automation_runs(automation,notification_key) WHERE notification_key IS NOT NULL;
CREATE TABLE automation_request_usage (
 run TEXT NOT NULL REFERENCES automation_runs(id), ordinal INTEGER NOT NULL,
 automation TEXT NOT NULL REFERENCES automations(id), at INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
 PRIMARY KEY(run,ordinal)
) STRICT;
CREATE INDEX automation_usage_period ON automation_request_usage(automation,at);
CREATE INDEX automation_provider_active ON automation_runs(actual_provider,status);
CREATE TABLE automation_attempts (
 run TEXT NOT NULL REFERENCES automation_runs(id), attempt INTEGER NOT NULL, fence INTEGER NOT NULL,
 at INTEGER NOT NULL, session TEXT, turn TEXT, outcome TEXT, finished_at INTEGER,
 PRIMARY KEY(run,attempt)
) STRICT;
