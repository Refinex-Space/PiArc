CREATE TABLE media_jobs (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    turn TEXT NOT NULL,
    call TEXT NOT NULL,
    created INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    visible INTEGER NOT NULL DEFAULT 1 CHECK(visible IN (0,1)),
    state TEXT NOT NULL CHECK (json_valid(state)),
    UNIQUE(session, turn, call)
);
CREATE INDEX media_jobs_created ON media_jobs(created);
CREATE INDEX media_jobs_phase ON media_jobs(json_extract(state, '$.phase'));

-- A deleted conversation relinquishes its files but cannot reset a paid spending limit.
-- The short-lived accounting entry contains no prompt, source material or session identity.
CREATE TABLE media_credit_ledger (
    id TEXT PRIMARY KEY, created INTEGER NOT NULL, credits REAL NOT NULL CHECK (credits >= 0)
);
CREATE INDEX media_credit_period ON media_credit_ledger(created);
CREATE TRIGGER reserve_media_credits AFTER INSERT ON media_jobs
WHEN json_extract(NEW.state, '$.reservedCredits') > 0
BEGIN
    INSERT INTO media_credit_ledger VALUES(NEW.id,NEW.created,json_extract(NEW.state,'$.reservedCredits'));
END;
CREATE TRIGGER settle_media_credits AFTER UPDATE OF state ON media_jobs
BEGIN
    UPDATE media_credit_ledger SET credits=coalesce(json_extract(NEW.state,'$.credits'),
       json_extract(NEW.state,'$.reservedCredits'),credits) WHERE id=NEW.id;
END;
-- Charge stored originals and reserve in-flight output before a paid submission.
-- A fork shares a hard link but is conservatively counted against its own session quota.
CREATE VIEW media_storage AS
SELECT session,
    coalesce(json_extract(state,'$.artifact.bytes'),
        CASE WHEN json_extract(state,'$.phase') IN ('submitting','queued','generating','downloading','paused','downloadFailed')
          THEN CASE json_extract(state,'$.kind') WHEN 'image' THEN 8388608 WHEN 'audio' THEN 16777216 WHEN 'video' THEN 134217728 ELSE 0 END
          ELSE 0 END) AS bytes
FROM media_jobs;
CREATE UNIQUE INDEX media_pending_fingerprint
ON media_jobs(session,turn,json_extract(state,'$.fingerprint'))
WHERE json_extract(state,'$.fingerprint') IS NOT NULL AND json_extract(state,'$.phase')
IN ('submitting','submissionUnknown','queued','generating','downloading','downloadFailed','paused','cancelRequested');
