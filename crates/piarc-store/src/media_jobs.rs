//! Durable billing reservations and compare-and-swap transitions for remote generation tasks.
use crate::{Error, Result, Store};
use rusqlite::{OptionalExtension, Row, params};
use serde_json::Value;

/// Local identity and metadata. Provider keys, temporary URLs and media bytes never belong here.
#[derive(Debug, Clone)]
pub struct MediaJob {
    pub id: String,
    pub session: String,
    pub turn: String,
    pub call: String,
    pub created: i64,
    pub revision: i64,
    pub state: Value,
}

fn row(r: &Row<'_>) -> rusqlite::Result<MediaJob> {
    let doc: String = r.get(6)?;
    let state = serde_json::from_str(&doc).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(MediaJob {
        id: r.get(0)?,
        session: r.get(1)?,
        turn: r.get(2)?,
        call: r.get(3)?,
        created: r.get(4)?,
        revision: r.get(5)?,
        state,
    })
}

impl Store {
    /// Acquire the sole right to submit. The rolling account-wide credit limit and active-job
    /// limit are checked inside the same SQLite statement as the unique call reservation.
    pub fn reserve_media_job(&self, j: &MediaJob, since: i64, limit: u32) -> Result<bool> {
        let external_api = j.state["billing"] == "api"
            && j.state["connection"].is_string()
            && j.state["reservedCredits"].is_null();
        let reserved = j.state["reservedCredits"].as_u64().unwrap_or(0);
        if !external_api && (reserved == 0 || reserved > u64::from(limit)) {
            return Ok(false);
        }
        self.conn
            .execute(
                "DELETE FROM media_credit_ledger WHERE created < ?1",
                [since],
            )
            .map_err(Error::sqlite("cannot expire media budget entries"))?;
        self.conn.execute(
            "INSERT INTO media_jobs(id,session,turn,call,created,revision,state)
             SELECT ?1,?2,?3,?4,?5,0,?6
             WHERE (?11 OR (SELECT coalesce(sum(credits),0) FROM media_credit_ledger WHERE created >= ?7) + ?8 <= ?9)
             AND (SELECT coalesce(sum(bytes),0) FROM media_storage WHERE session=?2)+?10<=536870912
             AND (SELECT coalesce(sum(bytes),0) FROM media_storage)+?10<=2147483648
             AND (SELECT count(*) FROM media_jobs WHERE json_extract(state,'$.phase') IN ('submitting','queued','generating','downloading')) < 4
             ON CONFLICT DO NOTHING",
            params![j.id,j.session,j.turn,j.call,j.created,j.state.to_string(),since,i64::try_from(reserved).unwrap_or(i64::MAX),limit, media_reservation(&j.state),external_api],
        ).map(|n| n == 1).map_err(Error::sqlite("cannot reserve media generation"))
    }

    /// Persist a transition once. A stale worker cannot overwrite a newer result or cancellation.
    pub fn advance_media_job(&self, j: &mut MediaJob) -> Result<bool> {
        let n = self
            .conn
            .execute(
                "UPDATE media_jobs SET state=?3, revision=revision+1 WHERE id=?1 AND revision=?2",
                params![j.id, j.revision, j.state.to_string()],
            )
            .map_err(Error::sqlite("cannot update media task"))?;
        if n == 1 {
            j.revision += 1;
        }
        Ok(n == 1)
    }

    /// Resolve a result through its session and tool call.
    pub fn media_job_for_call(
        &self,
        session: &str,
        turn: &str,
        call: &str,
    ) -> Result<Option<MediaJob>> {
        self.conn.query_row("SELECT id,session,turn,call,created,revision,state FROM media_jobs WHERE visible=1 AND session=?1 AND turn=?2 AND call=?3",
        params![session,turn,call],row).optional().map_err(Error::sqlite("cannot resolve media call"))
    }

    /// Resolve a reference only in the session that owns it.
    pub fn session_media_job(&self, session: &str, id: &str) -> Result<Option<MediaJob>> {
        self.conn.query_row("SELECT id,session,turn,call,created,revision,state FROM media_jobs WHERE visible=1 AND session=?1 AND (id=?2 OR json_extract(state,'$.sourceGeneration')=?2)",
        params![session,id],row).optional().map_err(Error::sqlite("cannot resolve session media"))
    }

    /// Original bytes and live reservations used by this session and by the app.
    pub fn media_storage_used(&self, session: &str) -> Result<(i64, i64)> {
        self.conn.query_row("SELECT coalesce(sum(CASE WHEN session=?1 THEN bytes ELSE 0 END),0),coalesce(sum(bytes),0) FROM media_storage",[session],
          |r|Ok((r.get(0)?,r.get(1)?))).map_err(Error::sqlite("cannot calculate media storage"))
    }
    /// Rolling credit commitments, including previous sessions and unconfirmed submissions.
    pub fn media_credits_used(&self, since: i64) -> Result<f64> {
        self.conn
            .query_row(
                "SELECT coalesce(sum(credits),0) FROM media_credit_ledger WHERE created>=?1",
                [since],
                |r| r.get(0),
            )
            .map_err(Error::sqlite("cannot calculate media spending"))
    }

    /// The billing side of the Usage report. A forked or imported original is not billed again.
    pub fn media_billing(
        &self,
        workspace: Option<&str>,
    ) -> Result<Option<piarc_protocol::usage::MediaBilling>> {
        let summary=self.conn.query_row("SELECT count(*),coalesce(sum(json_extract(state,'$.credits')),0),
            coalesce(sum(CASE WHEN json_extract(state,'$.credits') IS NULL THEN json_extract(state,'$.reservedCredits') ELSE 0 END),0),count(*) FILTER (WHERE json_extract(state,'$.billing')='api')
            FROM media_jobs WHERE json_extract(state,'$.account') IS NOT NULL AND json_extract(state,'$.sourceGeneration') IS NULL AND (?1 IS NULL OR json_extract(state,'$.workspace')=?1)",[workspace],|r|Ok(piarc_protocol::usage::MediaBilling{
                attempts:r.get(0)?,reported_credits:r.get(1)?,unconfirmed_credits:r.get(2)?,api_attempts:Some(r.get(3)?).filter(|n|*n>0)
            })).map_err(Error::sqlite("cannot read media billing"))?;
        Ok((summary.attempts > 0).then_some(summary))
    }
    /// Public outcome of the most recent call for each operation on one credential grant.
    /// Never returns a prompt, a result locator, or workspace and session information.
    pub fn media_outcomes(
        &self,
        account: &str,
        since: i64,
    ) -> Result<std::collections::BTreeMap<(String, String), String>> {
        let err = |e| Error::sqlite("cannot read media connection outcomes")(e);
        let mut q=self.conn.prepare(
            "SELECT json_extract(state,'$.tool'), json_extract(state,'$.phase'), json_extract(state,'$.reason'), json_extract(state,'$.model')
             FROM media_jobs WHERE created>=?1 AND json_extract(state,'$.account')=?2 AND json_extract(state,'$.sourceGeneration') IS NULL
             ORDER BY created DESC,id DESC LIMIT 64").map_err(err)?;
        let mut outcomes = std::collections::BTreeMap::new();
        let mut rows = q.query(params![since, account]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let tool: String = row.get(0).map_err(err)?;
            let phase: String = row.get(1).map_err(err)?;
            let reason: Option<String> = row.get(2).map_err(err)?;
            let status = match (phase.as_str(), reason.as_deref()) {
                ("completed", _) => "supported",
                (_, Some("unauthorized")) => "unauthorized",
                (_, Some("rateLimited" | "insufficientCredits")) => "temporarilyUnavailable",
                (_, Some("taskOrModelUnavailable" | "unsupportedEndpoint")) => "unsupported",
                _ => "unknown",
            };
            outcomes
                .entry((tool, row.get(3).map_err(err)?))
                .or_insert_with(|| status.to_owned());
        }
        Ok(outcomes)
    }
    /// Whether this branch has any media receipt.
    pub fn has_session_media(&self, id: &str) -> Result<bool> {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM media_jobs WHERE session=?1 AND visible=1)",
                [id],
                |r| r.get(0),
            )
            .map_err(Error::sqlite("cannot check session media"))
    }
    /// Recent visible media references, without reading historical binaries.
    pub fn recent_session_media(&self, id: &str) -> Result<Vec<MediaJob>> {
        let err = |e| Error::sqlite("cannot read media references")(e);
        let mut q=self.conn.prepare("SELECT id,session,turn,call,created,revision,state FROM media_jobs WHERE session=?1 AND visible=1 ORDER BY created DESC,id LIMIT 20").map_err(err)?;
        q.query_map([id], row)
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)
    }

    /// All attempts of a session, including ones reachable only on a different branch.
    pub fn media_jobs_of(&self, session: &str) -> Result<Vec<MediaJob>> {
        let err = |e| Error::sqlite("cannot list session media jobs")(e);
        let mut q=self.conn.prepare("SELECT id,session,turn,call,created,revision,state FROM media_jobs WHERE session=?1").map_err(err)?;
        q.query_map([session], row)
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)
    }

    /// Revoke access before moving the session leaf; stale workers lose their CAS.
    pub fn hide_session_media(&self, session: &str) -> Result<()> {
        self.conn.execute("UPDATE media_jobs SET visible=0,state=json_set(state,'$.branchPending',1),revision=revision+1 WHERE session=?1 AND visible=1",[session])
            .map(drop).map_err(Error::sqlite("cannot hide media from previous branch"))
    }

    /// A crash while moving the conversation leaf keeps retrieval suspended until reopen.
    pub fn pending_media_branch(&self, session: &str) -> Result<bool> {
        self.conn.query_row("SELECT EXISTS(SELECT 1 FROM media_jobs WHERE session=?1 AND json_extract(state,'$.branchPending')=1)",[session],|r|r.get(0)).map_err(Error::sqlite("cannot check media branch reconciliation"))
    }

    /// The owner has projected its actual branch and restored all reachable items.
    pub fn finish_media_branch(&self, session: &str) -> Result<()> {
        self.conn.execute("UPDATE media_jobs SET state=json_remove(state,'$.branchPending'),revision=revision+1 WHERE session=?1 AND json_extract(state,'$.branchPending')=1",[session]).map(drop).map_err(Error::sqlite("cannot finish media branch reconciliation"))
    }

    /// Reveal only the calls returned by the current branch's history projector.
    pub fn reveal_media_job(&self, id: &str) -> Result<()> {
        self.conn
            .execute(
                "UPDATE media_jobs SET visible=1,revision=revision+1 WHERE id=?1 AND visible=0",
                [id],
            )
            .map(drop)
            .map_err(Error::sqlite("cannot restore media branch visibility"))
    }

    /// Link a completed original to the history of a fork. No payable task is created.
    pub fn add_inherited_media(&self, j: &MediaJob) -> Result<()> {
        self.conn.execute("INSERT INTO media_jobs(id,session,turn,call,created,revision,state) VALUES(?1,?2,?3,?4,?5,0,?6) ON CONFLICT(session,turn,call) DO NOTHING",
        params![j.id,j.session,j.turn,j.call,j.created,j.state.to_string()]).map(drop).map_err(Error::sqlite("cannot link inherited media"))
    }

    /// After a crash the provider may have accepted these submissions. Retain the reservation.
    pub fn interrupt_media_submissions(&self) -> Result<()> {
        self.conn.execute("UPDATE media_jobs SET state=CASE json_extract(state,'$.phase') WHEN 'submitting' THEN json_set(state,'$.phase','submissionUnknown','$.reason','deliveryUnknown') ELSE json_set(state,'$.phase','paused','$.reason','cancelUnconfirmed') END,revision=revision+1 WHERE json_extract(state,'$.phase') IN ('submitting','cancelRequested')",[])
        .map(drop).map_err(Error::sqlite("cannot reconcile unacknowledged media jobs"))
    }

    /// Only acknowledged tasks can be queried. No recovery operation is a POST.
    pub fn recoverable_media_jobs(&self) -> Result<Vec<MediaJob>> {
        let error = |e| Error::sqlite("cannot list active media tasks")(e);
        let mut query=self.conn.prepare("SELECT id,session,turn,call,created,revision,state FROM media_jobs WHERE visible=1 AND json_extract(state,'$.branchPending') IS NULL AND json_extract(state,'$.remoteId') IS NOT NULL AND json_extract(state,'$.phase') IN ('queued','generating','downloading','cancelRequested') ORDER BY created").map_err(error)?;
        query
            .query_map([], row)
            .map_err(error)?
            .collect::<rusqlite::Result<_>>()
            .map_err(error)
    }
}

fn media_reservation(state: &Value) -> i64 {
    match state["kind"].as_str() {
        Some("image") => 8 * 1024 * 1024,
        Some("audio") => 16 * 1024 * 1024,
        Some("video") => 128 * 1024 * 1024,
        _ => 0,
    }
}
