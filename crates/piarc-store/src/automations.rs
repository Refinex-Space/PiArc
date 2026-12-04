//! Durable schedule definitions, immutable revisions, dispatch claims and result history.
use piarc_protocol::automation::{
    AutomationAnswer, AutomationRecord, AutomationRun, AutomationSpec,
};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Debug, thiserror::Error)]
pub enum LedgerError {
    #[error("automation database: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("invalid automation data: {0}")]
    Encoding(#[from] serde_json::Error),
    #[error("the automation changed, reached a limit, or is no longer available")]
    Conflict,
}
type Result<T> = std::result::Result<T, LedgerError>;
pub struct Ledger(Connection);

fn decode<T: serde::de::DeserializeOwned>(row: &Row<'_>, i: usize) -> rusqlite::Result<T> {
    serde_json::from_str(&row.get::<_, String>(i)?).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(i, rusqlite::types::Type::Text, Box::new(e))
    })
}
const DEFINITIONS: &str = "SELECT d.id,d.revision,d.generation,d.status,d.next_at,d.starts,v.spec FROM automations d JOIN automation_revisions v ON v.automation=d.id AND v.revision=d.revision";
fn definition(r: &Row<'_>) -> rusqlite::Result<AutomationRecord> {
    Ok(AutomationRecord {
        id: r.get(0)?,
        revision: r.get(1)?,
        generation: r.get(2)?,
        status: r.get(3)?,
        next_at: r.get(4)?,
        starts: r.get(5)?,
        spec: decode(r, 6)?,
    })
}
const RUNS: &str = "SELECT r.id,r.automation,r.revision,r.scheduled_at,r.created_at,r.finished_at,r.trigger,r.status,r.session,r.turn,r.summary,r.unread,v.spec,r.requests,r.attempts,r.actual_provider,r.actual_model,r.outcome,r.evidence FROM automation_runs r JOIN automation_revisions v ON v.automation=r.automation AND v.revision=r.revision JOIN automations d ON d.id=r.automation";
fn run(r: &Row<'_>) -> rusqlite::Result<AutomationRun> {
    Ok(AutomationRun {
        id: r.get(0)?,
        automation_id: r.get(1)?,
        revision: r.get(2)?,
        scheduled_at: r.get(3)?,
        created_at: r.get(4)?,
        finished_at: r.get(5)?,
        trigger: r.get(6)?,
        status: r.get(7)?,
        session_id: r.get(8)?,
        turn_id: r.get(9)?,
        summary: r.get(10)?,
        unread: r.get(11)?,
        snapshot: decode(r, 12)?,
        requests: r.get(13)?,
        attempts: r.get(14)?,
        model: r
            .get::<_, Option<String>>(15)?
            .zip(r.get(16)?)
            .map(|(provider, id)| piarc_protocol::session::ModelRef { provider, id }),
        outcome: r.get(17)?,
        evidence: if r.get::<_, Option<String>>(18)?.is_some() {
            decode(r, 18)?
        } else {
            Vec::new()
        },
    })
}
fn audit(db: &Connection, id: &str, action: &str, now: i64) -> Result<()> {
    db.execute("INSERT INTO audit_events(at,kind,workspace,detail) SELECT ?3,'automation',workspace,json_object('automationId',id,'action',?2,'revision',revision) FROM automations WHERE id=?1",params![id,action,now])?;
    Ok(())
}
fn record(db: &Connection, id: &str) -> Result<AutomationRecord> {
    db.query_row(&format!("{DEFINITIONS} WHERE d.id=?1"), [id], definition)
        .optional()?
        .ok_or(LedgerError::Conflict)
}
/// Flags associated with a single terminal transition.
#[derive(Clone, Copy)]
pub struct ResultPolicy {
    pub inbox: bool,
    pub stop: bool,
}
pub enum Change<'a> {
    Create {
        id: &'a str,
        spec: &'a AutomationSpec,
        identity: &'a str,
        next: i64,
    },
    Edit {
        identity: &'a str,
        id: &'a str,
        revision: i64,
        spec: &'a AutomationSpec,
        next: Option<i64>,
        reschedule: bool,
    },
    Status {
        id: &'a str,
        revision: i64,
        status: &'a str,
        next: Option<i64>,
    },
    RunNow {
        id: &'a str,
        revision: i64,
        run_id: &'a str,
    },
    Read {
        run_id: &'a str,
    },
    Cancel {
        run_id: &'a str,
    },
}
impl Ledger {
    /// The ordinary Store has already applied migrations. This writer requires durable WAL commits.
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(crate::BUSY_TIMEOUT)?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
        Ok(Self(db))
    }
    pub fn list(
        &self,
        workspace: Option<&str>,
        after: &str,
        limit: u32,
    ) -> Result<Vec<AutomationRecord>> {
        Ok(self.0.prepare(&format!("{DEFINITIONS} WHERE d.status!='archived' AND d.id>?2 AND (?1 IS NULL OR d.workspace=?1) ORDER BY d.id LIMIT ?3"))?.query_map(params![workspace,after,limit.clamp(1,100)],definition)?.collect::<rusqlite::Result<_>>()?)
    }
    pub fn get(&self, id: &str) -> Result<AutomationRecord> {
        record(&self.0, id)
    }
    pub fn identity(&self, id: &str) -> Result<String> {
        Ok(self
            .0
            .query_row("SELECT identity FROM automations WHERE id=?1", [id], |r| {
                r.get(0)
            })?)
    }
    pub fn get_run(&self, id: &str) -> Result<AutomationRun> {
        self.0
            .query_row(&format!("{RUNS} WHERE r.id=?1"), [id], run)
            .optional()?
            .ok_or(LedgerError::Conflict)
    }
    pub fn history(
        &self,
        workspace: Option<&str>,
        id: Option<&str>,
        inbox: bool,
        cursor: (i64, &str),
        limit: u32,
    ) -> Result<Vec<AutomationRun>> {
        Ok(self.0.prepare(&format!("{RUNS} WHERE (?1 IS NULL OR d.workspace=?1) AND (?2 IS NULL OR d.id=?2) AND (?3=0 OR r.inbox=1) AND (r.created_at,r.id)<(?4,?5) ORDER BY r.created_at DESC,r.id DESC LIMIT ?6"))?.query_map(params![workspace,id,inbox,cursor.0,cursor.1,limit.clamp(1,100)],run)?.collect::<rusqlite::Result<_>>()?)
    }
    pub fn receipt(&self, key: &str, digest: &str) -> Result<Option<Value>> {
        receipt(&self.0, key, digest)
    }
    pub fn change(&mut self, key: &str, digest: &str, now: i64, op: Change<'_>) -> Result<Value> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(result) = receipt(&tx, key, digest)? {
            return Ok(result);
        }
        let out = match op {
            Change::Create {
                id,
                spec,
                identity,
                next,
            } => {
                let n=tx.execute("INSERT INTO automations(id,workspace,identity,revision,generation,status,next_at,created_at) SELECT ?1,?2,?3,1,1,'active',?4,?5 WHERE (SELECT COUNT(*) FROM automations WHERE status!='archived')<1000",params![id,spec.workspace,identity,next,now])?;
                if n != 1 {
                    return Err(LedgerError::Conflict);
                }
                tx.execute(
                    "INSERT INTO automation_revisions VALUES(?1,1,?2,?3)",
                    params![id, now, serde_json::to_string(spec)?],
                )?;
                audit(&tx, id, "create", now)?;
                serde_json::to_value(record(&tx, id)?)?
            }
            Change::Edit {
                identity,
                id,
                revision,
                spec,
                next,
                reschedule,
            } => {
                if tx.execute("UPDATE automations SET revision=revision+1,generation=generation+?4,identity=?5,next_at=CASE WHEN ?4 AND status='active' THEN ?3 ELSE next_at END WHERE id=?1 AND revision=?2 AND status IN ('active','paused','disabled')",params![id,revision,next,reschedule,identity])?!=1{return Err(LedgerError::Conflict)}
                tx.execute(
                    "INSERT INTO automation_revisions VALUES(?1,?2,?3,?4)",
                    params![id, revision + 1, now, serde_json::to_string(spec)?],
                )?;
                cancel_pending(&tx, id, now)?;
                audit(&tx, id, "update", now)?;
                serde_json::to_value(record(&tx, id)?)?
            }
            Change::Status {
                id,
                revision,
                status,
                next,
            } => {
                if tx.execute("UPDATE automations SET revision=revision+1,status=?3,next_at=?4 WHERE id=?1 AND revision=?2 AND status!='archived' AND (?3='archived' OR (?3='active' AND status='paused') OR (?3='paused' AND status='active') OR (?3='completed' AND status IN ('active','paused')))",params![id,revision,status,next])?!=1{return Err(LedgerError::Conflict)}
                tx.execute("INSERT INTO automation_revisions SELECT automation,revision+1,?3,spec FROM automation_revisions WHERE automation=?1 AND revision=?2",params![id,revision,now])?;
                cancel_pending(&tx, id, now)?;
                audit(&tx, id, status, now)?;
                serde_json::to_value(record(&tx, id)?)?
            }
            Change::RunNow {
                id,
                revision,
                run_id,
            } => manual_run(&tx, id, revision, run_id, key, now)?,
            Change::Read { run_id } => {
                if tx.execute("UPDATE automation_runs SET unread=0 WHERE id=?1", [run_id])? == 0 {
                    return Err(LedgerError::Conflict);
                }
                json!({"runId":run_id,"unread":false})
            }
            Change::Cancel { run_id } => cancel_run(&tx, run_id, now)?,
        };
        tx.execute(
            "INSERT INTO automation_requests VALUES(?1,?2,?3)",
            params![key, digest, serde_json::to_string(&out)?],
        )?;
        tx.commit()?;
        Ok(out)
    }
    pub fn due(&self, now: i64) -> Result<Vec<AutomationRecord>> {
        Ok(self.0.prepare(&format!("{DEFINITIONS} WHERE d.status='active' AND d.next_at<=?1 ORDER BY d.next_at,d.id LIMIT 32"))?.query_map([now],definition)?.collect::<rusqlite::Result<_>>()?)
    }
    pub fn next_wake(&self) -> Result<Option<i64>> {
        Ok(self.0.query_row("SELECT MIN(t) FROM (SELECT MIN(next_at) t FROM automations WHERE status='active' UNION ALL SELECT MIN(ready_at) t FROM automation_runs WHERE status='queued')",[],|r|r.get(0))?)
    }
    /// Materialize all selected logical slots and advance the cursor in one transaction.
    pub fn schedule(
        &mut self,
        d: &AutomationRecord,
        slots: &[(String, i64, bool)],
        next: Option<i64>,
        now: i64,
    ) -> Result<bool> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute("UPDATE automations SET next_at=?4 WHERE id=?1 AND revision=?2 AND next_at=?3 AND status='active'",params![d.id,d.revision,d.next_at,next])?!=1{return Ok(false)}
        for (id, at, skip) in slots {
            let occupied=tx.query_row("SELECT count(*) FROM automation_runs WHERE automation=?1 AND status IN ('preparing','dispatching','running','waitingForApproval')",[&d.id],|r|r.get::<_,i64>(0))?>0;
            if !*skip
                && occupied
                && d.spec.overlap == piarc_protocol::automation::AutomationOverlap::Coalesce
            {
                tx.execute("UPDATE automation_runs SET status='skipped',summary='coalesced',finished_at=?2 WHERE automation=?1 AND status='queued' AND trigger='schedule'",params![d.id,now])?;
            }
            let pending = tx.query_row(
                "SELECT count(*) FROM automation_runs WHERE automation=?1 AND status='queued'",
                [&d.id],
                |r| r.get::<_, i64>(0),
            )?;
            let skip = *skip
                || (occupied
                    && d.spec.overlap == piarc_protocol::automation::AutomationOverlap::Skip)
                || (pending >= 1 && (occupied || slots.len() == 1))
                || pending >= 3;
            insert_run(
                &tx,
                d,
                id,
                &format!("{}:{}:{at}", d.id, d.generation),
                "schedule",
                (*at, now),
                if skip { "skipped" } else { "queued" },
            )?;
        }
        close_exhausted(&tx, &d.id)?;
        tx.commit()?;
        Ok(true)
    }
    pub fn queued(&self, now: i64) -> Result<Vec<AutomationRun>> {
        Ok(self.0.prepare(&format!("{RUNS} WHERE r.status='queued' AND r.ready_at<=?1 AND NOT EXISTS(SELECT 1 FROM automation_runs a JOIN automations b ON b.id=a.automation WHERE b.workspace=d.workspace AND a.status IN ('preparing','dispatching','running','waitingForApproval')) ORDER BY r.ready_at,r.id LIMIT 32"))?.query_map([now],run)?.collect::<rusqlite::Result<_>>()?)
    }
    pub fn claim(&mut self, id: &str, now: i64) -> Result<Option<i64>> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result=tx.query_row("UPDATE automation_runs AS r SET status='preparing',started_at=coalesce(started_at,?2),heartbeat_at=?2,fence=fence+1,attempts=attempts+1 WHERE id=?1 AND status='queued' AND ready_at<=?2 AND
     NOT EXISTS (SELECT 1 FROM automation_runs a JOIN automations b ON b.id=a.automation JOIN automations c ON c.id=r.automation WHERE b.workspace=c.workspace AND a.status IN ('preparing','dispatching','running','waitingForApproval')) AND (SELECT count(*) FROM automation_runs WHERE status IN ('preparing','dispatching','running','waitingForApproval'))<2 RETURNING fence",params![id,now],|r|r.get(0)).optional()?;
        if result.is_some() {
            tx.execute("INSERT INTO automation_attempts(run,attempt,fence,at) SELECT id,attempts,fence,?2 FROM automation_runs WHERE id=?1",params![id,now])?;
        }
        tx.commit()?;
        Ok(result)
    }
    pub fn dispatch(&mut self, id: &str, fence: i64, session: &str, turn: &str) -> Result<bool> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n=tx.execute("UPDATE automation_runs SET session=?3,turn=?4,status='dispatching' WHERE id=?1 AND fence=?2 AND status='preparing' AND EXISTS(SELECT 1 FROM automations d JOIN automation_revisions v ON v.automation=d.id AND v.revision=d.revision WHERE d.id=automation_runs.automation AND d.revision=automation_runs.revision AND d.status IN ('active','paused') AND (json_extract(v.spec,'$.end.maxRuns') IS NULL OR d.starts<json_extract(v.spec,'$.end.maxRuns')))",params![id,fence,session,turn])?;
        if n == 1 {
            tx.execute("UPDATE automations SET starts=starts+1 WHERE id=(SELECT automation FROM automation_runs WHERE id=?1)",[id])?;
        }
        tx.commit()?;
        Ok(n == 1)
    }
    pub fn finish(
        &mut self,
        id: &str,
        fence: i64,
        status: &str,
        summary: &str,
        policy: ResultPolicy,
        now: i64,
    ) -> Result<bool> {
        self.finish_report(
            id,
            fence,
            status,
            &AutomationAnswer {
                outcome: status.into(),
                summary: summary.into(),
                evidence: Vec::new(),
            },
            policy,
            now,
        )
    }
    /// Write the outcome, stable evidence, unread result and termination decision atomically.
    pub fn finish_report(
        &mut self,
        id: &str,
        fence: i64,
        status: &str,
        result: &AutomationAnswer,
        policy: ResultPolicy,
        now: i64,
    ) -> Result<bool> {
        let ResultPolicy { inbox, stop } = policy;
        let summary = &result.summary;
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute("UPDATE automation_runs SET status=?3,summary=?4,finished_at=?5,inbox=?6,unread=?6,notice_sent=0 WHERE id=?1 AND fence=?2 AND status IN ('preparing','dispatching','running','waitingForApproval')",params![id,fence,status,summary,now,inbox])?==0{return Ok(false)}
        let (automation, revision): (String, i64) = tx.query_row(
            "SELECT automation,revision FROM automation_runs WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut stable: Vec<_> = result
            .evidence
            .iter()
            .filter(|s| !s.starts_with("file:"))
            .collect();
        stable.sort_unstable();
        let key = serde_json::to_string(&(&result.outcome, &result.summary, stable))?;
        let repeated=tx.query_row("SELECT EXISTS(SELECT 1 FROM automation_runs WHERE automation=?1 AND notification_key=?2 AND id!=?3)",params![automation,key,id],|r|r.get::<_,bool>(0))?;
        tx.execute("UPDATE automation_runs SET outcome=?2,evidence=?3,notification_key=?4,unread=CASE WHEN ?5 THEN 0 ELSE unread END,inbox=CASE WHEN ?5 THEN 0 ELSE inbox END WHERE id=?1",params![id,result.outcome,serde_json::to_string(&result.evidence)?,key,repeated])?;
        if stop {
            tx.execute("UPDATE automations SET status='completed',next_at=NULL WHERE id=?1 AND revision=?2 AND status='active'",params![automation,revision])?;
        }
        tx.execute(
            "UPDATE automation_attempts SET outcome=?3,finished_at=?4 WHERE run=?1 AND fence=?2",
            params![id, fence, status, now],
        )?;
        if matches!(status, "failed" | "needsAttention") {
            let failures:i64=tx.query_row("SELECT count(*) FROM (SELECT status FROM automation_runs WHERE automation=?1 AND finished_at IS NOT NULL AND status NOT IN ('skipped','cancelled') ORDER BY finished_at DESC,id DESC LIMIT 3) WHERE status IN ('failed','needsAttention')",[&automation],|r|r.get(0))?;
            if failures==3 && tx.execute("UPDATE automations SET status='paused',next_at=NULL,revision=revision+1 WHERE id=?1 AND revision=?2 AND status='active'",params![automation,revision])?==1{
                tx.execute("INSERT INTO automation_revisions SELECT automation,revision+1,?3,spec FROM automation_revisions WHERE automation=?1 AND revision=?2",params![automation,revision,now])?;
                cancel_pending(&tx,&automation,now)?;audit(&tx,&automation,"repeatedFailures",now)?;
            }
        }
        close_exhausted(&tx, &automation)?;
        audit(&tx, &automation, status, now)?;
        tx.commit()?;
        Ok(true)
    }
    /// Called only after acquiring the data directory's OS-owned scheduler lock.
    pub fn recover(&mut self, now: i64) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("UPDATE automation_runs SET status='queued',ready_at=?1,fence=fence+1 WHERE status='preparing' AND session IS NULL",[now])?;
        tx.execute("UPDATE automation_runs SET status='needsAttention',summary='deliveryUnknown',finished_at=?1,inbox=1,unread=1,fence=fence+1 WHERE status IN ('preparing','dispatching','running','waitingForApproval')",[now])?;
        tx.commit()?;
        Ok(())
    }
}
fn cancel_run(tx: &rusqlite::Transaction<'_>, run_id: &str, now: i64) -> Result<Value> {
    if tx.execute("UPDATE automation_runs SET status='cancelled',finished_at=?2,fence=fence+1 WHERE id=?1 AND status IN ('queued','preparing','dispatching','running','waitingForApproval')",params![run_id,now])?!=1{return Err(LedgerError::Conflict)}
    let id: String = tx.query_row(
        "SELECT automation FROM automation_runs WHERE id=?1",
        [run_id],
        |r| r.get(0),
    )?;
    audit(tx, &id, "cancelRun", now)?;
    Ok(json!({"runId":run_id,"status":"cancelled"}))
}
fn manual_run(
    tx: &Transaction<'_>,
    id: &str,
    revision: i64,
    run_id: &str,
    key: &str,
    now: i64,
) -> Result<Value> {
    let d = record(tx, id)?;
    if d.revision != revision
        || !matches!(d.status.as_str(), "active" | "paused")
        || d.spec
            .end
            .max_runs
            .is_some_and(|n| d.starts >= i64::from(n))
    {
        return Err(LedgerError::Conflict);
    }
    if tx.query_row("SELECT EXISTS(SELECT 1 FROM automation_runs WHERE automation=?1 AND status IN ('queued','preparing','dispatching','running','waitingForApproval'))",[id],|r|r.get::<_,bool>(0))?{return Err(LedgerError::Conflict)}
    insert_run(
        tx,
        &d,
        run_id,
        &format!("manual:{key}"),
        "manual",
        (now, now),
        "queued",
    )?;
    audit(tx, id, "runNow", now)?;
    Ok(json!({"runId":run_id,"status":"queued"}))
}
fn close_exhausted(tx: &Transaction<'_>, id: &str) -> Result<()> {
    tx.execute("UPDATE automations AS d SET status='completed',next_at=NULL WHERE id=?1 AND status='active' AND (next_at IS NULL OR starts>=(SELECT json_extract(spec,'$.end.maxRuns') FROM automation_revisions WHERE automation=d.id AND revision=d.revision)) AND NOT EXISTS(SELECT 1 FROM automation_runs WHERE automation=d.id AND status IN ('queued','preparing','dispatching','running','waitingForApproval'))",[id])?;
    Ok(())
}
fn cancel_pending(tx: &Transaction<'_>, id: &str, now: i64) -> Result<()> {
    tx.execute("UPDATE automation_runs SET status='cancelled',finished_at=?2,summary='definitionChanged' WHERE automation=?1 AND status='queued'",params![id,now])?;
    Ok(())
}
fn receipt(db: &Connection, key: &str, digest: &str) -> Result<Option<Value>> {
    let row = db
        .query_row(
            "SELECT fingerprint,response FROM automation_requests WHERE request_key=?1",
            [key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    row.map(|(found, body)| {
        if found == digest {
            Ok(serde_json::from_str(&body)?)
        } else {
            Err(LedgerError::Conflict)
        }
    })
    .transpose()
}
fn insert_run(
    tx: &Transaction<'_>,
    d: &AutomationRecord,
    id: &str,
    key: &str,
    trigger: &str,
    (at, now): (i64, i64),
    status: &str,
) -> Result<()> {
    tx.execute("INSERT INTO automation_runs(id,automation,revision,generation,occurrence,trigger,scheduled_at,created_at,ready_at,status,finished_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,CASE WHEN ?9='skipped' THEN ?8 END)",params![id,d.id,d.revision,d.generation,key,trigger,at,now,status])?;
    Ok(())
}
impl Ledger {
    pub fn proposal(&self, id: &str, now: i64) -> Result<Value> {
        self.0
            .query_row(
                "SELECT command FROM automation_proposals WHERE id=?1 AND expires>?2",
                params![id, now],
                |r| decode(r, 0),
            )
            .optional()?
            .ok_or(LedgerError::Conflict)
    }
    pub fn propose(
        &mut self,
        id: &str,
        workspace: &str,
        session: &str,
        call: &str,
        command: &Value,
        now: i64,
    ) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM automation_proposals WHERE expires<=?1 AND NOT EXISTS(SELECT 1 FROM automation_requests WHERE request_key='proposal:'||automation_proposals.id)",[now])?;
        let n=tx.execute("INSERT INTO automation_proposals(id,workspace,session,call_id,expires,command) SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT count(*) FROM automation_proposals WHERE expires>?7)<256",params![id,workspace,session,call,now+600000,command.to_string(),now])?;
        if n != 1 {
            return Err(LedgerError::Conflict);
        }
        tx.commit()?;
        Ok(())
    }
    pub fn retire_thread(&mut self, session: &str, now: i64) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ids=tx.prepare("SELECT d.id FROM automations d JOIN automation_revisions v ON v.automation=d.id AND v.revision=d.revision WHERE d.status IN ('active','paused') AND json_extract(v.spec,'$.target.sessionId')=?1")?.query_map([session],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for id in ids {
            tx.execute("UPDATE automations SET status='disabled',next_at=NULL,revision=revision+1 WHERE id=?1",[&id])?;
            tx.execute("INSERT INTO automation_revisions SELECT automation,revision+1,?2,spec FROM automation_revisions WHERE automation=?1 AND revision=(SELECT revision-1 FROM automations WHERE id=?1)",params![id,now])?;
            cancel_pending(&tx, &id, now)?;
            audit(&tx, &id, "threadChanged", now)?;
        }
        tx.commit()?;
        Ok(())
    }
    /// The actor explicitly refused before the first provider permit. An unknown delivery
    /// cannot enter this branch. Reuse the logical occurrence and refund the unused start.
    pub fn busy_refusal(&mut self, id: &str, fence: i64, wait: bool, now: i64) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n=tx.execute("UPDATE automation_runs AS r SET status=CASE WHEN ?3 AND EXISTS(SELECT 1 FROM automations d WHERE d.id=r.automation AND d.status='active' AND d.revision=r.revision) THEN 'queued' ELSE 'skipped' END,ready_at=?4+30000,summary='sessionBusy',fence=fence+1 WHERE id=?1 AND fence=?2 AND status='dispatching' AND requests=0",params![id,fence,wait,now])?;
        if n == 1 {
            tx.execute(
                "UPDATE automation_runs SET finished_at=?2 WHERE id=?1 AND status='skipped'",
                params![id, now],
            )?;
            let owner: String = tx.query_row(
                "SELECT automation FROM automation_runs WHERE id=?1",
                [id],
                |r| r.get(0),
            )?;
            tx.execute(
                "UPDATE automations SET starts=max(0,starts-1) WHERE id=?1",
                [&owner],
            )?;
            close_exhausted(&tx, &owner)?;
        }
        tx.commit()?;
        Ok(())
    }
}
impl Ledger {
    pub fn card(&self, session: &str, call: &str, now: i64) -> Result<Value> {
        let found=self.0.query_row("SELECT id,expires,command FROM automation_proposals WHERE session=?1 AND call_id=?2",params![session,call],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,decode::<Value>(r,2)?)) ).optional()?;
        let Some((id, expires, command)) = found else {
            return Ok(json!({"state":"unavailable"}));
        };
        let key = format!("proposal:{id}");
        let saved = self
            .0
            .query_row(
                "SELECT response FROM automation_requests WHERE request_key=?1",
                [key],
                |r| decode::<Value>(r, 0),
            )
            .optional()?;
        let current = saved
            .as_ref()
            .and_then(|v| v["id"].as_str())
            .or_else(|| command["id"].as_str())
            .map(|key| self.get(key))
            .transpose()?;
        Ok(
            json!({"state":if saved.is_some(){"committed"}else if expires<=now{"expired"}else{"pending"},"proposalId":id,"command":command,"current":current,"receipt":saved}),
        )
    }
    pub fn dismiss(&self, id: &str) -> Result<()> {
        self.0.execute(
            "UPDATE automation_proposals SET expires=0 WHERE id=?1",
            [id],
        )?;
        Ok(())
    }
    /// Count retained automatic worktrees, including cold sessions. A removed session has
    /// released its ownership; a reserved, unfinished session also counts toward the limit.
    pub fn retained_worktrees(&self, workspace: &str) -> Result<i64> {
        Ok(self.0.query_row("SELECT count(DISTINCT r.session) FROM automation_runs r JOIN automations d ON d.id=r.automation JOIN automation_revisions v ON v.automation=d.id AND v.revision=r.revision LEFT JOIN sessions s ON s.id=r.session WHERE d.workspace=?1 AND r.session IS NOT NULL AND json_extract(v.spec,'$.target.worktree')=1 AND s.worktree_removed_at IS NULL AND (s.id IS NOT NULL OR r.finished_at IS NULL)",[workspace],|r|r.get(0))?)
    }
    pub fn attach_identity(&self, id: &str, fence: i64, session: &str, turn: &str) -> Result<bool> {
        Ok(self.0.execute("UPDATE automation_runs SET session=?3,turn=?4 WHERE id=?1 AND fence=?2 AND status='preparing'",params![id,fence,session,turn])?==1)
    }
    pub fn take_notifications(&mut self) -> Result<Vec<Option<String>>> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rows=tx.prepare("SELECT r.id,r.session,v.spec,r.status FROM automation_runs r JOIN automation_revisions v ON v.automation=r.automation AND v.revision=r.revision WHERE r.inbox=1 AND r.notice_sent=0 ORDER BY r.created_at LIMIT 32")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,decode::<AutomationSpec>(r,2)?,r.get::<_,String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut out = vec![];
        for (id, session, spec, status) in rows {
            tx.execute(
                "UPDATE automation_runs SET notice_sent=1 WHERE id=?1",
                [&id],
            )?;
            use piarc_protocol::automation::AutomationNotify as N;
            let notify = match spec.notify {
                N::Silent => false,
                N::Failures => status == "failed",
                N::Attention => matches!(status.as_str(), "needsAttention" | "waitingForApproval"),
                N::Always | N::Findings => true,
            };
            if notify {
                out.push(session);
            }
        }
        tx.commit()?;
        Ok(out)
    }
    pub fn unread_count(&self, workspace: Option<&str>) -> Result<i64> {
        Ok(self.0.query_row("SELECT count(*) FROM automation_runs r JOIN automations d ON d.id=r.automation WHERE inbox=1 AND unread=1 AND (?1 IS NULL OR d.workspace=?1)",[workspace],|r|r.get(0))?)
    }
    pub fn admit_request(
        &mut self,
        id: &str,
        fence: i64,
        turn: &str,
        model: &piarc_protocol::session::ModelRef,
        now: i64,
        limit: i64,
    ) -> Result<bool> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n=tx.execute("UPDATE automation_runs AS r SET requests=requests+1,status='running',heartbeat_at=?4,actual_provider=?6,actual_model=?7 WHERE id=?1 AND fence=?2 AND turn=?3 AND status IN ('dispatching','running') AND requests<?5
            AND (actual_provider IS NULL OR (actual_provider=?6 AND actual_model=?7))
            AND EXISTS(SELECT 1 FROM automation_revisions v WHERE v.automation=r.automation AND v.revision=r.revision
              AND (SELECT count(*) FROM automation_request_usage u WHERE u.automation=r.automation AND u.at>?4-86400000)<coalesce(json_extract(v.spec,'$.budget.dailyRequests'),9223372036854775807)
              AND (SELECT count(*) FROM automation_request_usage u WHERE u.automation=r.automation AND u.at>?4-2592000000)<coalesce(json_extract(v.spec,'$.budget.monthlyRequests'),9223372036854775807))",
              params![id,fence,turn,now,limit,model.provider,model.id])?;
        if n == 1 {
            tx.execute("INSERT INTO automation_request_usage SELECT id,requests,automation,?2,actual_provider,actual_model FROM automation_runs WHERE id=?1",params![id,now])?;
            tx.execute("UPDATE automation_attempts SET session=(SELECT session FROM automation_runs WHERE id=?1),turn=?3 WHERE run=?1 AND fence=?2",params![id,fence,turn])?;
        }
        tx.commit()?;
        Ok(n == 1)
    }
}

impl Ledger {
    pub fn waiting(&self, id: &str, fence: i64, waiting: bool, now: i64) -> Result<bool> {
        Ok(self.0.execute("UPDATE automation_runs SET status=CASE WHEN ?3 THEN 'waitingForApproval' ELSE 'running' END,heartbeat_at=?4,inbox=?3,unread=?3,notice_sent=CASE WHEN ?3 THEN 0 ELSE notice_sent END WHERE id=?1 AND fence=?2 AND status=CASE WHEN ?3 THEN 'running' ELSE 'waitingForApproval' END",params![id,fence,waiting,now])?==1)
    }
    pub fn last_observation(&self, id: &str, revision: i64) -> Result<Option<AutomationAnswer>> {
        Ok(self.0.query_row("SELECT outcome,summary,evidence FROM automation_runs WHERE automation=?1 AND revision=?2 AND status='succeeded' AND outcome IS NOT NULL AND evidence IS NOT NULL ORDER BY finished_at DESC,id DESC LIMIT 1",params![id,revision],|r|Ok(AutomationAnswer{outcome:r.get(0)?,summary:r.get(1)?,evidence:decode(r,2)?})).optional()?)
    }
    pub fn stage_report(&self, id: &str, fence: i64, report: &AutomationAnswer) -> Result<bool> {
        Ok(self.0.execute("UPDATE automation_runs SET checkpoint=?3 WHERE id=?1 AND fence=?2 AND status='running'",params![id,fence,serde_json::to_string(report)?])?==1)
    }
}
impl Ledger {
    /// Pause an enumerated, revision-bound project selection in a single transaction.
    pub fn pause_many(
        &mut self,
        workspace: &str,
        targets: &[(String, i64)],
        key: &str,
        digest: &str,
        now: i64,
    ) -> Result<Value> {
        if targets.is_empty() || targets.len() > 100 {
            return Err(LedgerError::Conflict);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(response) = receipt(&tx, key, digest)? {
            return Ok(response);
        }
        let mut rows = Vec::new();
        for (id, rev) in targets {
            if tx.execute("UPDATE automations SET next_at=NULL,status='paused',revision=revision+1 WHERE workspace=?1 AND id=?2 AND revision=?3 AND status='active'",params![workspace,id,rev])?!=1{return Err(LedgerError::Conflict)}
            tx.execute("INSERT INTO automation_revisions SELECT automation,revision+1,?3,spec FROM automation_revisions WHERE automation=?1 AND revision=?2",params![id,rev,now])?;
            cancel_pending(&tx, id, now)?;
            audit(&tx, id, "paused", now)?;
            rows.push(record(&tx, id)?);
        }
        let result = json!({"status":"committed","tasks":rows});
        tx.execute(
            "INSERT INTO automation_requests VALUES(?1,?2,?3)",
            params![key, digest, result.to_string()],
        )?;
        tx.commit()?;
        Ok(result)
    }
}

impl Ledger {
    /// Only work provably rejected before its first model request may be retried automatically.
    pub fn preflight_failure(
        &mut self,
        id: &str,
        fence: i64,
        retryable: bool,
        safe_limit: u8,
        now: i64,
    ) -> Result<(String, bool)> {
        let row=self.0.query_row("SELECT r.status,r.attempts,r.requests,r.session,r.created_at,v.spec FROM automation_runs r JOIN automation_revisions v ON v.automation=r.automation AND v.revision=r.revision WHERE r.id=?1 AND r.fence=?2",params![id,fence],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,i64>(4)?,decode::<AutomationSpec>(r,5)?))).optional()?;
        let Some((stage, attempts, requests, session, created, spec)) = row else {
            return Ok(("cancelled".into(), false));
        };
        let delay = if attempts == 1 { 15000 } else { 60000 };
        let certain = stage == "preparing"
            && (session.is_none()
                || matches!(
                    spec.target,
                    piarc_protocol::automation::AutomationTarget::Thread { .. }
                ));
        if retryable
            && certain
            && attempts <= i64::from(safe_limit)
            && now + delay <= created + i64::from(spec.budget.timeout_minutes) * 60000
        {
            let tx = self
                .0
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            let changed=tx.execute("UPDATE automation_runs SET status='queued',fence=fence+1,ready_at=?3 WHERE id=?1 AND fence=?2 AND status='preparing' AND requests=0",params![id,fence,now+delay])?;
            if changed == 1 {
                tx.execute("UPDATE automation_attempts SET outcome='retryable',finished_at=?3 WHERE run=?1 AND fence=?2",params![id,fence,now])?;
            }
            tx.commit()?;
            return Ok(("queued".into(), changed == 1));
        }
        Ok((
            if requests > 0 || stage == "dispatching" {
                "needsAttention"
            } else {
                "failed"
            }
            .into(),
            false,
        ))
    }
}
