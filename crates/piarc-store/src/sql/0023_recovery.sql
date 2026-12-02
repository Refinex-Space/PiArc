CREATE TABLE uncertain_inputs (
    session TEXT NOT NULL,
    request_key TEXT NOT NULL,
    turn_id TEXT,
    uncertain INTEGER NOT NULL,
    intent_ended INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session, request_key)
);
CREATE INDEX uncertain_effect_turn ON uncertain_inputs(session, turn_id)
    WHERE uncertain=1 AND intent_ended=0;
CREATE TABLE recovery_stops (
    root_session TEXT NOT NULL,
    session TEXT NOT NULL,
    target TEXT NOT NULL,
    turn_id TEXT,
    decision TEXT NOT NULL,
    PRIMARY KEY (session, target)
);
