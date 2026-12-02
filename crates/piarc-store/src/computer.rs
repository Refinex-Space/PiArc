//! Durable, content-free receipts. A duplicate call never acquires the right to dispatch again.
use crate::{Error, Result, Store};
use rusqlite::params;
use serde_json::{Value, json};

/// Facts fixed after authorization, before handing a step to a desktop worker.
pub struct ComputerOperation<'a> {
    pub session: &'a str,
    pub call: &'a str,
    pub step: u32,
    pub kind: &'a str,
    pub app: &'a str,
    pub window: &'a str,
    pub now: i64,
}
impl Store {
    /// Reserve a unique step. Returns false for a duplicate, including after restart.
    ///
    /// # Errors
    /// A failed database write prevents dispatch.
    pub fn reserve_computer_operation(&self, op: &ComputerOperation<'_>) -> Result<bool> {
        self.conn.execute("INSERT INTO computer_operations(session_id,call_id,step,operation,app_id,window_id,status,created_at,updated_at)
            VALUES (?1,?2,?3,?4,?5,?6,'reserved',?7,?7) ON CONFLICT(session_id,call_id,step) DO NOTHING",
            params![op.session,op.call,op.step,op.kind,op.app,op.window,op.now]).map(|n|n==1).map_err(Error::sqlite("cannot reserve computer operation"))
    }
    /// Track the submission boundary or complete the step by comparing its previous state.
    ///
    /// # Errors
    /// The update could not be committed.
    pub fn transition_computer_operation(
        &self,
        session: &str,
        call: &str,
        step: u32,
        from: &str,
        to: &str,
        now: i64,
    ) -> Result<bool> {
        let valid = matches!(
            (from, to),
            ("reserved", "dispatching" | "notSent" | "unsupported")
                | (
                    "dispatching",
                    "notSent" | "possiblySent" | "sent" | "confirmed" | "unsupported"
                )
        );
        if !valid {
            return Ok(false);
        }
        self.conn
            .execute(
                "UPDATE computer_operations SET status=?1,updated_at=?2
             WHERE session_id=?3 AND call_id=?4 AND step=?5 AND status=?6",
                params![to, now, session, call, step, from],
            )
            .map(|n| n == 1)
            .map_err(Error::sqlite("cannot update computer operation"))
    }
    /// Reconcile the prior process, without executing any desktop input.
    ///
    /// # Errors
    /// A failed recovery is reported at Core startup.
    pub fn recover_computer_operations(&self, now: i64) -> Result<()> {
        self.conn.execute("UPDATE computer_operations SET status=CASE status WHEN 'reserved' THEN 'notSent' ELSE 'possiblySent' END,
            updated_at=?1 WHERE status IN ('reserved','dispatching')",[now]).map(drop).map_err(Error::sqlite("cannot reconcile computer operations"))
    }
    /// Last one hundred steps of this session. No image, argument, title or typed text is retained.
    ///
    /// # Errors
    /// Reading the journal failed.
    pub fn computer_history(&self, id: &str) -> Result<Vec<Value>> {
        let mut q=self.conn.prepare("SELECT call_id,step,operation,app_id,window_id,status,updated_at FROM computer_operations
            WHERE session_id=?1 ORDER BY created_at DESC, rowid DESC LIMIT 100").map_err(Error::sqlite("cannot read computer history"))?;
        q.query_map([id],|r|Ok(json!({"callId":r.get::<_,String>(0)?,"step":r.get::<_,u32>(1)?,
            "operation":r.get::<_,String>(2)?,"app":r.get::<_,String>(3)?,"window":r.get::<_,String>(4)?,
            "status":r.get::<_,String>(5)?,"updatedAt":r.get::<_,i64>(6)?}))).and_then(Iterator::collect)
            .map_err(Error::sqlite("cannot read computer history"))
    }
}
