//! Identities and negative observations for the existing session input and tool paths.
use crate::{Error, Result, Store};
use piarc_protocol::recovery::RecoveryDecision;
use rusqlite::{OptionalExtension, params};

impl Store {
    /// Retain a minimal association only at side-effect dispatch or on an actual uncertain
    /// HostLedger notification. Ordinary prompt acceptance remains the Host's responsibility.
    ///
    /// # Errors
    /// SQLite could not retain the observation.
    pub fn track_effect_input(
        &self,
        session: &str,
        key: &str,
        turn: Option<&str>,
        uncertain: bool,
    ) -> Result<()> {
        self.conn
            .execute(
                "INSERT INTO uncertain_inputs(session,request_key,turn_id,uncertain)
             VALUES(?1,?2,?3,?4)
             ON CONFLICT(session,request_key) DO UPDATE
             SET uncertain=max(uncertain,excluded.uncertain),
                 turn_id=coalesce(turn_id,excluded.turn_id)",
                params![session, key, turn, uncertain],
            )
            .map(drop)
            .map_err(Error::sqlite("cannot record interrupted input"))
    }

    /// Original turn if known, including a positive match with no observed acceptance.
    ///
    /// # Errors
    /// SQLite could not read the observation.
    pub fn effect_input(&self, session: &str, key: &str) -> Result<Option<(Option<String>, bool)>> {
        self.conn.query_row(
            "SELECT turn_id,uncertain FROM uncertain_inputs WHERE session=?1 AND request_key=?2",
            params![session, key],
            |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional().map_err(Error::sqlite("cannot reconcile interrupted input"))
    }

    /// Drop a normally finished turn's provisional link. A previously uncertain record is final.
    ///
    /// # Errors
    /// SQLite could not forget the link.
    pub fn finish_effect_input(&self, session: &str, turn: &str) -> Result<()> {
        self.conn
            .execute(
                "DELETE FROM uncertain_inputs WHERE session=?1 AND turn_id=?2 AND uncertain=0",
                params![session, turn],
            )
            .map(drop)
            .map_err(Error::sqlite("cannot finish observed input"))
    }

    /// The previous Core cannot answer for a still-provisional side-effecting input.
    ///
    /// # Errors
    /// SQLite could not update the observations.
    pub fn interrupt_effect_inputs(&self) -> Result<()> {
        self.conn
            .execute(
                "UPDATE uncertain_inputs SET uncertain=1 WHERE uncertain=0",
                [],
            )
            .map(drop)
            .map_err(Error::sqlite("cannot interrupt previous effectful inputs"))
    }

    /// A genuinely delivered user turn ends the previous intent's negative observations.
    ///
    /// # Errors
    /// SQLite could not retire its operation stops.
    pub fn user_intent_changed(&mut self, session: &str, turn: &str) -> Result<()> {
        let tx = self
            .conn
            .transaction()
            .map_err(Error::sqlite("cannot change recovery intent"))?;
        tx.execute(
            "UPDATE uncertain_inputs SET intent_ended=1
             WHERE session=?1 AND uncertain=1 AND turn_id IS NOT ?2",
            params![session, turn],
        )
        .map_err(Error::sqlite("cannot retire handed-over action scope"))?;
        tx.execute(
            "DELETE FROM recovery_stops WHERE root_session=?1 AND turn_id IS NOT ?2",
            params![session, turn],
        )
        .map_err(Error::sqlite("cannot retire previous operation stops"))?;
        tx.commit()
            .map_err(Error::sqlite("cannot commit recovery intent"))
    }

    /// Retain a refusal or exhausted probe without retaining its arguments.
    ///
    /// # Errors
    /// The observation could not be saved.
    pub fn stop_operations(
        &mut self,
        root: &str,
        session: &str,
        targets: &[String],
        turn: Option<&str>,
        decision: &RecoveryDecision,
    ) -> Result<()> {
        let text = serde_json::to_string(decision).map_err(|e| {
            Error::sqlite("cannot encode recovery decision")(
                rusqlite::Error::ToSqlConversionFailure(Box::new(e)),
            )
        })?;
        let tx = self
            .conn
            .transaction()
            .map_err(Error::sqlite("cannot begin recording operation stop"))?;
        for target in targets {
            tx.execute(
                "INSERT INTO recovery_stops(session,target,turn_id,decision,root_session) VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(session,target) DO UPDATE SET turn_id=excluded.turn_id,decision=excluded.decision",
                params![session, target, turn, text, root],
            ).map_err(Error::sqlite("cannot retain stopped operation"))?;
        }
        tx.commit()
            .map_err(Error::sqlite("cannot commit operation stop"))
    }

    /// Read only an exact stop under its owning session.
    ///
    /// # Errors
    /// The observation could not be read.
    pub fn stopped_operation(
        &self,
        session: &str,
        target: &str,
    ) -> Result<Option<RecoveryDecision>> {
        let text: Option<String> = self
            .conn
            .query_row(
                "SELECT decision FROM recovery_stops WHERE session=?1 AND target=?2",
                params![session, target],
                |row| row.get(0),
            )
            .optional()
            .map_err(Error::sqlite("cannot read stopped operation"))?;
        text.as_deref().map(decode).transpose()
    }
}

fn decode<T: serde::de::DeserializeOwned>(text: &str) -> Result<T> {
    serde_json::from_str(text).map_err(|e| {
        Error::sqlite("cannot decode recovery observation")(
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e)),
        )
    })
}
