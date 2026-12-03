//! A proposal or receipt is durable. The live connection and the right to dispatch are not.
use crate::{Error, Result, Store};
use piarc_protocol::preparation::PreparationPlan;
use rusqlite::{OptionalExtension, params};

impl Store {
    /// The latest preparation visible in this session, or a previous delivery of a named call.
    ///
    /// # Errors
    /// The database could not read or decode the plan.
    pub fn preparation(
        &self,
        owner: &str,
        origin: Option<(&str, &str, &str)>,
    ) -> Result<Option<PreparationPlan>> {
        let (session, turn, call) =
            origin.map_or((None, None, None), |(s, t, c)| (Some(s), Some(t), Some(c)));
        let data: Option<String> = self.conn.query_row(
            "SELECT plan FROM workspace_preparations WHERE owner=?1 AND (?2 IS NULL OR (session=?2 AND turn=?3 AND call=?4)) ORDER BY rowid DESC LIMIT 1",
            params![owner,session,turn,call], |row| row.get(0),
        ).optional().map_err(Error::sqlite("cannot read workspace preparation"))?;
        decode(data)
    }

    /// Latest outcome for this checkout operation, including refusals across unrelated tasks.
    ///
    /// # Errors
    /// The database could not read or decode the record.
    pub fn preparation_for_target(
        &self,
        owner: &str,
        fingerprint: &str,
    ) -> Result<Option<PreparationPlan>> {
        let data=self.conn.query_row("SELECT plan FROM workspace_preparations WHERE owner=?1 AND json_extract(plan,'$.fingerprint')=?2 ORDER BY rowid DESC LIMIT 1",params![owner,fingerprint],|r|r.get(0)).optional().map_err(Error::sqlite("cannot read previous preparation"))?;
        decode(data)
    }

    /// Register a proposal once. Updates must name the persisted predecessor status.
    ///
    /// # Errors
    /// The operation could not be recorded.
    pub fn save_preparation(&self, p: &PreparationPlan, previous: Option<&str>) -> Result<bool> {
        let data = serde_json::to_string(p)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
            .map_err(Error::sqlite("cannot encode workspace preparation"))?;
        let count = if let Some(previous)=previous {
            self.conn.execute("UPDATE workspace_preparations SET plan=?3 WHERE id=?1 AND owner=?2 AND json_extract(plan,'$.status')=?4", params![p.id,p.root_session_id,data,previous])
        } else {
            self.conn.execute("INSERT OR IGNORE INTO workspace_preparations(id,owner,session,turn,call,plan) VALUES(?1,?2,?3,?4,?5,?6)",params![p.id,p.root_session_id,p.session_id,p.turn_id,p.tool_call_id,data])
        }.map_err(Error::sqlite("cannot record workspace preparation"))?;
        Ok(count == 1)
    }
}

fn decode(data: Option<String>) -> Result<Option<PreparationPlan>> {
    data.map(|s| {
        serde_json::from_str(&s)
            .map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })
            .map_err(Error::sqlite("cannot decode workspace preparation"))
    })
    .transpose()
}

impl Store {
    /// Record the filesystem identities this dispatch created. Only a live, already
    /// dispatched preparation may add or revise its own checkpoint.
    ///
    /// # Errors
    /// The dispatch has ended or the database cannot persist its checkpoint.
    pub fn record_node_files(&self, p: &PreparationPlan, files: &str) -> Result<bool> {
        self.conn
            .execute(
                "INSERT INTO checkout_nodes(plan_id,checkout_id,files) SELECT id,?2,?3
             FROM workspace_preparations WHERE id=?1 AND json_extract(plan,'$.status')='dispatching'
             ON CONFLICT(plan_id) DO UPDATE SET files=excluded.files",
                params![p.id, p.checkout_id, files],
            )
            .map(|n| n == 1)
            .map_err(Error::sqlite("cannot record private Node files"))
    }

    /// Successful installations can serve their checkout. Reconciliation can inspect an
    /// exact dispatch irrespective of its terminal state, without minting execution rights.
    ///
    /// # Errors
    /// The database could not read the receipt.
    pub fn node_files(&self, checkout: &str, id: Option<&str>) -> Result<Option<String>> {
        self.conn.query_row(
            "SELECT n.files FROM checkout_nodes n JOIN workspace_preparations p ON p.id=n.plan_id
             WHERE n.checkout_id=?1 AND ((?2 IS NOT NULL AND p.id=?2) OR
             (?2 IS NULL AND json_extract(p.plan,'$.status')='succeeded'))
             ORDER BY n.rowid DESC LIMIT 1", params![checkout,id], |r| r.get(0),
        ).optional().map_err(Error::sqlite("cannot read private Node files"))
    }
}
