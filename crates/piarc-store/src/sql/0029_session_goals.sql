CREATE TABLE session_goals (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    bound INTEGER NOT NULL CHECK(bound IN (0,1)),
    version INTEGER NOT NULL,
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
) STRICT;
CREATE UNIQUE INDEX session_goal_binding ON session_goals(session) WHERE bound=1;
CREATE INDEX session_goal_history ON session_goals(session,id);
CREATE TABLE goal_events (
    goal TEXT NOT NULL REFERENCES session_goals(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    at INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    status TEXT NOT NULL,
    reason TEXT NOT NULL,
    findings TEXT CHECK(findings IS NULL OR json_valid(findings)),
    contract TEXT CHECK(contract IS NULL OR json_valid(contract)),
    PRIMARY KEY(goal,version)
) STRICT;
CREATE TABLE goal_commands (
    session TEXT NOT NULL,
    command TEXT NOT NULL,
    digest TEXT NOT NULL,
    goal TEXT NOT NULL REFERENCES session_goals(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    receipt TEXT NOT NULL CHECK(json_valid(receipt)),
    PRIMARY KEY(session,command)
) STRICT;
CREATE TABLE goal_requests (
    id TEXT NOT NULL,
    goal TEXT NOT NULL REFERENCES session_goals(id) ON DELETE CASCADE,
    turn TEXT NOT NULL,
    revision INTEGER NOT NULL,
    reserved INTEGER NOT NULL,
    used INTEGER,
    price TEXT CHECK(price IS NULL OR json_valid(price)),
    provider TEXT,
    model TEXT,
    caller TEXT NOT NULL,
    cost_held INTEGER,
    cost_used INTEGER,
    acknowledged INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(goal,id)
) STRICT;
CREATE TABLE goal_tools (
    goal TEXT NOT NULL REFERENCES session_goals(id) ON DELETE CASCADE,
    call TEXT NOT NULL,
    turn TEXT NOT NULL,
    tool TEXT NOT NULL,
    caller TEXT NOT NULL,
    media_job TEXT,
    credits INTEGER,
    PRIMARY KEY(goal,turn,caller,call)
) STRICT;

-- Media reservations and goal charges share the media job's INSERT transaction.
CREATE TRIGGER goal_media_limit BEFORE INSERT ON media_jobs
WHEN EXISTS(SELECT 1 FROM goal_tools t JOIN session_goals g ON t.goal=g.id
            WHERE g.session=NEW.session AND t.turn=NEW.turn AND t.call=NEW.call
              AND (g.bound=0 OR json_extract(g.snapshot,'$.status')!='active'
                OR json_extract(g.snapshot,'$.turnId') IS NOT NEW.turn
                OR coalesce(json_extract(NEW.state,'$.reservedCredits'),0)<=0
                OR json_extract(NEW.state,'$.reservedCredits')+coalesce(json_extract(g.snapshot,'$.mediaReservedCredits'),0)
                    >coalesce(json_extract(g.snapshot,'$.contract.budget.mediaCredits'),0)))
BEGIN
    UPDATE session_goals SET version=version+1,snapshot=json_set(snapshot,'$.version',version+1,'$.status','budgetLimited','$.reason','mediaBudget')
      WHERE session=NEW.session AND bound=1 AND json_extract(snapshot,'$.turnId')=NEW.turn AND json_extract(snapshot,'$.status')='active';
    INSERT INTO goal_events(goal,version,at,revision,status,reason) SELECT id,version,NEW.created,json_extract(snapshot,'$.revision'),'"budgetLimited"','mediaBudget' FROM session_goals
      WHERE session=NEW.session AND bound=1 AND json_extract(snapshot,'$.turnId')=NEW.turn AND json_extract(snapshot,'$.reason')='mediaBudget' ON CONFLICT DO NOTHING;
    SELECT RAISE(IGNORE);
END;
CREATE TRIGGER goal_media_charge AFTER INSERT ON media_jobs
WHEN EXISTS(SELECT 1 FROM goal_tools WHERE turn=NEW.turn AND call=NEW.call)
BEGIN
    UPDATE goal_tools SET media_job=NEW.id,credits=json_extract(NEW.state,'$.reservedCredits')
      WHERE turn=NEW.turn AND call=NEW.call AND goal IN (SELECT id FROM session_goals WHERE session=NEW.session);
    UPDATE session_goals SET version=version+1,snapshot=json_set(snapshot,'$.version',version+1,'$.mediaReservedCredits',
      coalesce(json_extract(snapshot,'$.mediaReservedCredits'),0)+json_extract(NEW.state,'$.reservedCredits'))
      WHERE id IN (SELECT goal FROM goal_tools WHERE media_job=NEW.id);
END;
