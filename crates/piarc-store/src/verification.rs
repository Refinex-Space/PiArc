//! Session-private observations survive index rebuilds and are removed with the session.
use crate::{Error, Result, Store};
use piarc_protocol::verification::VerificationEvidence;
use rusqlite::{OptionalExtension, params};

impl Store {
    /// Reserve an attempt before dispatch, using the Core-generated reference.
    ///
    /// # Errors
    /// Serialization or storage failed.
    pub fn reserve_verification(&self, fact: &VerificationEvidence) -> Result<()> {
        self.conn.execute("INSERT INTO verification_evidence(attempt,root_session,session,running,observation,turn_id,call_id)
            VALUES (?1,?2,?3,1,?4,?5,?6)", params![fact.attempt_id,fact.root_session_id,fact.session_id,encode(fact)?,fact.turn_id,fact.tool_call_id])
            .map(drop).map_err(Error::sqlite("cannot reserve verification evidence"))
    }

    /// Atomically reserve the Core-observed turn and call before execution. A cold main session
    /// with no current turn cannot replay any earlier use of that call ID. For children without
    /// a child turn, the root turn bounds the claim when known.
    ///
    /// # Errors
    /// SQLite could not reserve the observation.
    pub fn claim_verification(&self, fact: &VerificationEvidence) -> Result<bool> {
        let changed = self.conn.execute(
            "INSERT INTO verification_evidence(attempt,root_session,session,running,observation,turn_id,call_id)
             SELECT ?1,?2,?3,1,?4,?5,?6 WHERE NOT EXISTS
               (SELECT 1 FROM verification_evidence WHERE root_session=?2 AND session=?3 AND call_id=?6
                AND (turn_id=?5 OR (?5 IS NULL AND (?2=?3 OR json_extract(observation,'$.rootTurnId') IS ?7))))",
            params![fact.attempt_id,fact.root_session_id,fact.session_id,encode(fact)?,fact.turn_id,fact.tool_call_id,fact.root_turn_id]
        ).map_err(Error::sqlite("cannot claim verified execution"))?;
        Ok(changed == 1)
    }

    /// One unambiguous, owner- and turn-bound observation for an undelivered tool result.
    /// The caller separately checks its kind and target digest.
    ///
    /// # Errors
    /// SQLite could not look up the execution.
    pub fn verification_for_call(
        &self,
        root: &str,
        session: &str,
        turn: &str,
        call: &str,
    ) -> Result<Option<VerificationEvidence>> {
        let mut q=self.conn.prepare_cached("SELECT attempt FROM verification_evidence WHERE root_session=?1 AND session=?2 AND (turn_id=?3 OR (root_session!=session AND turn_id IS NULL AND json_extract(observation,'$.rootTurnId')=?3)) AND call_id=?4 LIMIT 2")
           .map_err(Error::sqlite("cannot query execution identity"))?;
        let ids = q
            .query_map(params![root, session, turn, call], |r| {
                r.get::<_, String>(0)
            })
            .and_then(Iterator::collect::<rusqlite::Result<Vec<_>>>)
            .map_err(Error::sqlite("cannot read execution identity"))?;
        if let [id] = ids.as_slice() {
            self.verification(root, session, id)
        } else {
            Ok(None)
        }
    }

    /// An automatically woken turn cannot repeat an effect from a lost prompt just by changing
    /// its tool-call ID. A real user input retires this hold, leaving the old request key final.
    ///
    /// # Errors
    /// SQLite could not read the recovery observation.
    pub fn handed_over_attempt(
        &self,
        fact: &VerificationEvidence,
    ) -> Result<Option<VerificationEvidence>> {
        let prior:Option<String>=self.conn.query_row(
            "SELECT v.attempt FROM verification_evidence v JOIN uncertain_inputs u ON u.session=v.root_session
             AND u.turn_id=coalesce(json_extract(v.observation,'$.rootTurnId'),v.turn_id)
             WHERE u.uncertain=1 AND u.intent_ended=0 AND v.root_session=?1 AND v.session=?2
             AND json_extract(v.observation,'$.kind')=?3 AND json_extract(v.observation,'$.targetDigest')=?4
             AND json_extract(v.observation,'$.checkoutId') IS ?5 AND json_extract(v.observation,'$.cwd') IS ?6
             ORDER BY v.rowid DESC LIMIT 1",
            params![fact.root_session_id,fact.session_id,match fact.kind {piarc_protocol::verification::VerificationKind::Command=>"command",piarc_protocol::verification::VerificationKind::Browser=>"browser",piarc_protocol::verification::VerificationKind::Preparation=>"preparation"},fact.target_digest,fact.checkout_id,fact.cwd],|r|r.get(0)).optional().map_err(Error::sqlite("cannot reconcile prior effect"))?;
        match prior {
            Some(id) => self.verification(&fact.root_session_id, &fact.session_id, &id),
            None => Ok(None),
        }
    }

    /// The last Core-observed red test for exactly the same sampled inputs on this turn.
    ///
    /// # Errors
    /// SQLite could not read the observation.
    pub fn unchanged_failed_test(
        &self,
        fact: &VerificationEvidence,
    ) -> Result<Option<VerificationEvidence>> {
        if fact.input_digest.is_none()
            || fact.environment_digest.is_none()
            || fact.turn_id.is_none()
        {
            return Ok(None);
        }
        let attempt: Option<String> = self.conn.query_row(
            "SELECT attempt FROM verification_evidence WHERE root_session=?1 AND session=?2 AND turn_id=?3
             AND json_extract(observation,'$.targetDigest')=?4 AND json_extract(observation,'$.kind')='command'
             AND json_extract(observation,'$.checkoutId') IS ?5 AND json_extract(observation,'$.cwd') IS ?6
             ORDER BY rowid DESC LIMIT 1",
            params![fact.root_session_id,fact.session_id,fact.turn_id,fact.target_digest,fact.checkout_id,fact.cwd],
            |r|r.get(0)).optional().map_err(Error::sqlite("cannot check previous test outcome"))?;
        let Some(id) = attempt else { return Ok(None) };
        Ok(self
            .verification(&fact.root_session_id, &fact.session_id, &id)?
            .filter(|last| {
                last.applicability == piarc_protocol::verification::Applicability::InputsMatch
                    && last.test_status == Some(piarc_protocol::verification::CaseOutcome::Failed)
                    && last.input_digest == fact.input_digest
                    && last.environment_digest == fact.environment_digest
                    && last.sandboxed == fact.sandboxed
            }))
    }

    /// Advance a running observation. A late callback cannot overwrite a terminal row or
    /// recreate an attempt removed with its session.
    ///
    /// # Errors
    /// Serialization or storage failed.
    pub fn put_verification(&self, fact: &VerificationEvidence, running: bool) -> Result<()> {
        self.conn
            .execute(
                "UPDATE verification_evidence SET running=?4,observation=?5
            WHERE attempt=?1 AND root_session=?2 AND session=?3 AND running=1",
                params![
                    fact.attempt_id,
                    fact.root_session_id,
                    fact.session_id,
                    running,
                    encode(fact)?
                ],
            )
            .map(drop)
            .map_err(Error::sqlite("cannot advance verification evidence"))
    }

    /// A task may finish before its initial tool result arrives. Attach only the task ID;
    /// the start notification cannot write back a cached running or terminal payload.
    ///
    /// # Errors
    /// The task link could not be persisted.
    pub fn bind_verification_task(&self, attempt: &str, task: &str) -> Result<()> {
        self.conn.execute("UPDATE verification_evidence SET observation=json_set(observation,'$.taskId',?2) WHERE attempt=?1 AND running=1",params![attempt,task])
            .map(drop).map_err(Error::sqlite("cannot bind verification task"))
    }

    /// Read an opaque reference under its actual owner, only for items on the requested page.
    ///
    /// # Errors
    /// The record could not be read or decoded.
    pub fn verification(
        &self,
        root: &str,
        session: &str,
        attempt: &str,
    ) -> Result<Option<VerificationEvidence>> {
        self.conn.query_row("SELECT observation FROM verification_evidence WHERE attempt=?1 AND root_session=?2 AND session=?3",
            params![attempt,root,session], |r| {
                let json:String=r.get(0)?;
                serde_json::from_str(&json).map_err(|e|rusqlite::Error::FromSqlConversionFailure(0,rusqlite::types::Type::Text,Box::new(e)))
            }).optional().map_err(Error::sqlite("cannot read verification evidence"))
    }

    /// A killed Host may not have delivered a result reference. A unique non-success attempt
    /// on this exact turn can still be reconciled from Core's own execution record.
    ///
    /// # Errors
    /// A storage error.
    pub fn unresolved_verification(
        &self,
        session: &str,
        turn: &str,
        call: &str,
    ) -> Result<Option<VerificationEvidence>> {
        let mut q=self.conn.prepare_cached("SELECT attempt FROM verification_evidence WHERE root_session=?1 AND session=?1 AND turn_id=?2 AND call_id=?3 LIMIT 2")
            .map_err(Error::sqlite("cannot query unresolved attempt"))?;
        let ids = q
            .query_map(params![session, turn, call], |r| r.get::<_, String>(0))
            .and_then(Iterator::collect::<rusqlite::Result<Vec<_>>>)
            .map_err(Error::sqlite("cannot read unresolved attempt"))?;
        let [id] = ids.as_slice() else {
            return Ok(None);
        };
        use piarc_protocol::verification::VerificationStatus as Status;
        Ok(self.verification(session, session, id)?.filter(|f| {
            matches!(
                f.status,
                Status::Running | Status::Interrupted | Status::Unknown
            )
        }))
    }

    /// A worker without a Core-observed turn can be bound only to a unique child call.
    ///
    /// # Errors
    /// A storage error.
    pub fn unique_child_verification(&self, root: &str, child: &str, call: &str) -> Result<bool> {
        self.conn.query_row("SELECT count(*)=1 FROM (SELECT 1 FROM verification_evidence WHERE root_session=?1 AND session=?2 AND turn_id IS NULL AND call_id=?3 LIMIT 2)",params![root,child,call],|r|r.get(0))
            .map_err(Error::sqlite("cannot disambiguate child verification"))
    }

    /// Core restart cannot certify how an outstanding foreground or background call ended.
    ///
    /// # Errors
    /// The previous Core's attempts could not be reconciled.
    pub fn interrupt_verification(&self) -> Result<()> {
        self.conn.execute("UPDATE verification_evidence SET running=0,
            observation=json_set(json_remove(observation,'$.endedAt','$.exitCode','$.signal','$.tests','$.testStatus'),'$.status','interrupted','$.applicability','scopeUnknown') WHERE running=1", [])
            .map(drop).map_err(Error::sqlite("cannot interrupt verification evidence"))
    }
}

fn encode(fact: &VerificationEvidence) -> Result<String> {
    serde_json::to_string(fact)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
        .map_err(Error::sqlite("cannot encode verification evidence"))
}
