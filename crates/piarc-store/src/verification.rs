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
