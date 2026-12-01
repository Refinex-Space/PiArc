//! Session selection and single-use operation records. A missing selection can use only
//! a user-designated default development environment in the same attached workspace.
use crate::environments::EnvironmentOwner;
use crate::{Error, Result, Store};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub environment: Option<String>,
    pub revision: i64,
}

fn db(source: rusqlite::Error) -> Error {
    Error::Sqlite {
        context: "cannot access environment session state",
        source,
    }
}

impl Store {
    /// The explicit selection, or the active default when this session has never been bound.
    ///
    /// # Errors
    /// SQLite failed to read the binding.
    pub fn session_environment(&self, session: &str, owner: &EnvironmentOwner) -> Result<Binding> {
        let selected=self.conn.query_row("SELECT CASE WHEN workspace_id=?2 AND owner_revision=?3 THEN environment_id ELSE NULL END,revision
            FROM environment_bindings WHERE session_id=?1",params![session,owner.id,owner.revision],
            |r|Ok(Binding{environment:r.get(0)?,revision:r.get(1)?})).optional().map_err(db)?;
        Ok(selected.unwrap_or(Binding {
            environment: None,
            revision: 0,
        }))
    }

    /// A default is a preference for a new session, never an implicit switch of a live one.
    ///
    /// # Errors
    /// SQLite failed to read the workspace default.
    pub fn default_environment(&self, owner: &EnvironmentOwner) -> Result<Binding> {
        let environment=self.conn.query_row("SELECT id FROM environments WHERE workspace_id=?1 AND is_default=1 AND enabled=1 AND kind IN ('local','development')",
            [&owner.id],|r|r.get(0)).optional().map_err(db)?;
        Ok(Binding {
            environment,
            revision: 0,
        })
    }

    /// Capture the default at creation. No row is written for a workspace without one.
    ///
    /// # Errors
    /// SQLite could not record the selection.
    pub fn initialize_environment_binding(
        &self,
        session: &str,
        path: &str,
        now: i64,
    ) -> Result<()> {
        self.conn.execute("INSERT INTO environment_bindings(session_id,workspace_id,owner_revision,environment_id,revision,created_at)
            SELECT ?1,w.id,w.revision,e.id,1,?3 FROM environment_workspaces w JOIN environments e ON e.workspace_id=w.id
            WHERE w.path=?2 AND w.attached=1 AND e.enabled=1 AND e.is_default=1 AND e.kind IN ('local','development')
            ON CONFLICT(session_id) DO NOTHING",params![session,path,now]).map(drop).map_err(db)
    }

    /// Compare and swap a session's selection after native review, inside its exclusive actor op.
    ///
    /// # Errors
    /// SQLite failed to commit the new binding.
    pub fn bind_environment(
        &mut self,
        session: &str,
        directory: (&str, &str),
        owner: &EnvironmentOwner,
        environment: Option<&str>,
        revision: i64,
        now: i64,
    ) -> Result<bool> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db)?;
        if super::environments::active_owner(&tx, directory.0, directory.1)
            .map_err(db)?
            .as_ref()
            != Some(owner)
        {
            return Ok(false);
        }
        let valid:bool=tx.query_row("SELECT ?1 IS NULL OR EXISTS(SELECT 1 FROM environments WHERE id=?1 AND workspace_id=?2 AND enabled=1)",params![environment,owner.id],|r|r.get(0)).map_err(db)?;
        if !valid {
            return Ok(false);
        }
        let version = tx
            .query_row(
                "SELECT revision FROM environment_bindings WHERE session_id=?1",
                [session],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?
            .unwrap_or(0i64);
        if version != revision {
            return Ok(false);
        }
        tx.execute("INSERT INTO environment_bindings(session_id,workspace_id,owner_revision,environment_id,revision,created_at)
            VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(session_id) DO UPDATE SET workspace_id=excluded.workspace_id,
            owner_revision=excluded.owner_revision,environment_id=excluded.environment_id,revision=excluded.revision",
            params![session,owner.id,owner.revision,environment,version+1,now]).map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(true)
    }

    /// An indexed existence check before any directory inspection or resource query.
    ///
    /// # Errors
    /// SQLite failed to read the workspace association.
    pub fn has_environment_owner(&self, path: &str) -> Result<bool> {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM environment_workspaces WHERE attached=1 AND path=?1)",
                [path],
                |r| r.get(0),
            )
            .map_err(db)
    }
}

/// Only non-secret operation facts are journaled. The caller supplies a keyed digest of the review.
pub struct Operation<'a> {
    pub id: &'a str,
    pub session: &'a str,
    pub call: &'a str,
    pub workspace: &'a str,
    pub environment: &'a str,
    pub resource: &'a str,
    pub binding: i64,
    pub config: i64,
    pub kind: &'a str,
    pub risk: u8,
    pub digest: &'a str,
    pub now: i64,
}
impl Store {
    /// Recent operation receipts for exactly one resource. Neither arguments nor business values are returned.
    ///
    /// # Errors
    /// Reading the journal failed.
    pub fn environment_history(
        &self,
        workspace: &str,
        environment: &str,
        resource: &str,
    ) -> Result<Vec<serde_json::Value>> {
        let mut query=self.conn.prepare("SELECT id,operation,decision,status,created_at,duration_ms,affected_rows FROM environment_operations WHERE workspace_id=?1 AND environment_id=?2 AND resource_id=?3 ORDER BY created_at DESC,rowid DESC LIMIT 30").map_err(db)?;
        let rows=query.query_map(params![workspace,environment,resource],|r|Ok(serde_json::json!({
            "id":r.get::<_,String>(0)?,"operation":r.get::<_,String>(1)?,"decision":r.get::<_,String>(2)?,
            "status":r.get::<_,String>(3)?,"time":r.get::<_,i64>(4)?,"duration":r.get::<_,Option<i64>>(5)?,"affected":r.get::<_,Option<i64>>(6)?
        }))).map_err(db)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db)
    }

    /// Reserve the call id before asking for consent or submitting it to a driver.
    ///
    /// # Errors
    /// The operation journal could not be written.
    pub fn reserve_environment_operation(&self, op: &Operation<'_>) -> Result<bool> {
        self.conn.execute("INSERT INTO environment_operations(id,session_id,call_id,workspace_id,environment_id,resource_id,binding_revision,config_revision,operation,risk,decision,status,created_at,request_digest)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'pending','pending',?11,?12) ON CONFLICT(session_id,call_id) DO NOTHING",
            params![op.id,op.session,op.call,op.workspace,op.environment,op.resource,op.binding,op.config,op.kind,op.risk,op.now,op.digest]).map(|n|n==1).map_err(db)
    }

    /// Update a row without retaining operation arguments, raw SQL or returned business data.
    ///
    /// # Errors
    /// The outcome could not be committed.
    pub fn finish_environment_operation(
        &self,
        id: &str,
        decision: &str,
        status: &str,
        duration: i64,
        affected: Option<i64>,
    ) -> Result<()> {
        self.conn.execute("UPDATE environment_operations SET decision=?1,status=?2,duration_ms=?3,affected_rows=?4 WHERE id=?5",
            params![decision,status,duration,affected,id]).map(drop).map_err(db)
    }
}

impl Store {
    /// Mark the submission boundary before handing the operation to a driver.
    ///
    /// # Errors
    /// The journal could not be committed.
    pub fn start_environment_operation(&self, id: &str, decision: &str) -> Result<bool> {
        self.conn.execute("UPDATE environment_operations SET status='running', decision=?2 WHERE id=?1 AND status='pending'",
          params![id,decision]).map(|n|n==1).map_err(db)
    }
    /// An interrupted write may already have committed remotely. Reopening never resubmits it.
    ///
    /// # Errors
    /// The previous process's operation records could not be recovered.
    pub fn recover_environment_operations(&self) -> Result<()> {
        self.conn.execute("UPDATE environment_operations SET status=CASE WHEN status='pending' THEN 'expired'
            WHEN risk>=2 THEN 'outcomeUnknown' ELSE 'cancelled' END WHERE status IN ('pending','running')",[]).map(drop).map_err(db)
    }
}
