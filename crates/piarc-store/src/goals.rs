//! Durable goal snapshots, optimistic writes, revision history and request accounting.
use piarc_protocol::goal::{GoalStatus, GoalTicket, SessionGoal};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::{Error, Result, Store};

fn db(e: rusqlite::Error) -> Error {
    Error::sqlite("goal ledger")(e)
}
fn encode<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value)
        .map_err(|e| db(rusqlite::Error::ToSqlConversionFailure(Box::new(e))))
}
fn decode(text: String) -> rusqlite::Result<SessionGoal> {
    serde_json::from_str(&text).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })
}
fn snapshot(conn: &Connection, session: &str) -> Result<Option<SessionGoal>> {
    conn.query_row(
        "SELECT snapshot FROM session_goals WHERE session=?1 AND bound=1",
        [session],
        |row| decode(row.get(0)?),
    )
    .optional()
    .map_err(db)
}
/// Outcome of an atomic application write.
#[derive(Debug, PartialEq, Eq)]
pub enum Write {
    Applied,
    Replay,
    Conflict,
}

fn event(conn: &Connection, g: &SessionGoal, contract: bool) -> Result<()> {
    let original = if contract {
        Some(encode(&g.contract)?)
    } else {
        None
    };
    conn.execute("INSERT INTO goal_events(goal,version,at,revision,status,reason,contract,findings) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",params![g.id,g.version,g.updated_at,g.revision,encode(&g.status)?,g.reason,original,(!g.findings.is_empty()).then(||encode(&g.findings)).transpose()?]).map_err(db)?;
    Ok(())
}
impl Store {
    /// Reads the one current binding of a session.
    pub fn session_goal(&self, session: &str) -> Result<Option<SessionGoal>> {
        snapshot(&self.conn, session)
    }
    /// Checks idempotency before deriving a command from current state.
    pub fn goal_command(&self, session: &str, id: &str) -> Result<Option<(String, Value)>> {
        self.conn
            .query_row(
                "SELECT digest,receipt FROM goal_commands WHERE session=?1 AND command=?2",
                params![session, id],
                |r| {
                    let snapshot: String = r.get(1)?;
                    Ok((
                        r.get(0)?,
                        serde_json::from_str(&snapshot).map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                1,
                                rusqlite::types::Type::Text,
                                Box::new(e),
                            )
                        })?,
                    ))
                },
            )
            .optional()
            .map_err(db)
    }
    /// Commits a state transition, its audit and its optional client command in one transaction.
    pub fn write_goal(
        &mut self,
        previous: Option<u32>,
        g: &SessionGoal,
        command: Option<(&str, &str)>,
        contract: bool,
    ) -> Result<Write> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db)?;
        if let Some((id, digest)) = command {
            let saved: Option<String> = tx
                .query_row(
                    "SELECT digest FROM goal_commands WHERE session=?1 AND command=?2",
                    params![g.session_id, id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db)?;
            if let Some(saved) = saved {
                return Ok(if saved == digest {
                    Write::Replay
                } else {
                    Write::Conflict
                });
            }
        }
        let bound = g.status != GoalStatus::Archived;
        let text = encode(g)?;
        let applied = if let Some(old) = previous {
            tx.execute("UPDATE session_goals SET version=?4,bound=?5,snapshot=?6 WHERE session=?1 AND id=?2 AND bound=1 AND version=?3",params![g.session_id,g.id,old,g.version,bound,text]).map_err(db)?
        } else {
            tx.execute("INSERT INTO session_goals(id,session,bound,version,snapshot) VALUES(?1,?2,1,?3,?4) ON CONFLICT DO NOTHING",params![g.id,g.session_id,g.version,text]).map_err(db)?
        };
        if applied == 0 {
            return Ok(Write::Conflict);
        }
        if g.reason == "uncertainAcknowledged" {
            tx.execute("UPDATE goal_requests SET acknowledged=1 WHERE goal=?1 AND used IS NULL AND acknowledged=0",[&g.id]).map_err(db)?;
        }
        event(&tx, g, contract)?;
        if let Some((id, digest)) = command {
            tx.execute(
                "INSERT INTO goal_commands VALUES(?1,?2,?3,?4,?5,?6)",
                params![
                    g.session_id,
                    id,
                    digest,
                    g.id,
                    g.version,
                    if bound { text.as_str() } else { "null" }
                ],
            )
            .map_err(db)?;
        }
        tx.commit().map_err(db)?;
        Ok(Write::Applied)
    }
    /// A denied reservation and a cancelled turn cannot send an untouched contract to human acceptance.
    pub fn goal_has_settled_work(&self, id: &str, revision: u32) -> Result<bool> {
        self.conn.query_row("SELECT EXISTS(SELECT 1 FROM goal_events WHERE goal=?1 AND revision=?2 AND reason='evaluating')",params![id,revision],|r|r.get(0)).map_err(db)
    }
    /// Recent committed lifecycle events, optionally including the accepted contract revisions.
    pub fn goal_history(&self, session: &str) -> Result<Vec<Value>> {
        let mut q=self.conn.prepare("SELECT e.goal,e.version,e.at,e.revision,e.status,e.reason,e.contract,e.findings,e.rowid FROM goal_events e JOIN session_goals g ON g.id=e.goal WHERE g.session=?1 ORDER BY e.rowid DESC LIMIT 100").map_err(db)?;
        q.query_map([session],|r|{
            let status:String=r.get(4)?;let contract:Option<String>=r.get(6)?;let findings:Option<String>=r.get(7)?;
            Ok(json!({"event":r.get::<_,i64>(8)?,"findings":findings.map(|s|serde_json::from_str::<Value>(&s)).transpose().map_err(|e|rusqlite::Error::FromSqlConversionFailure(7,rusqlite::types::Type::Text,Box::new(e)))?,"id":r.get::<_,String>(0)?,"version":r.get::<_,u32>(1)?,"at":r.get::<_,i64>(2)?,"revision":r.get::<_,u32>(3)?,"status":status.trim_matches('"'),"reason":r.get::<_,String>(5)?,"contract":contract.map(|s|serde_json::from_str::<Value>(&s)).transpose().map_err(|e|rusqlite::Error::FromSqlConversionFailure(6,rusqlite::types::Type::Text,Box::new(e)))?}))
        }).map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)
    }
    /// Reserve before sending. Settlement belongs to the original ticket even after pause or clear.
    pub fn goal_request(
        &mut self,
        p: &piarc_protocol::goal::GoalRequestParams,
        cost: Option<u64>,
        price: Option<&piarc_protocol::usage::ModelPrice>,
        now: i64,
    ) -> Result<bool> {
        let sql_cost = cost
            .map(i64::try_from)
            .transpose()
            .map_err(|e| db(rusqlite::Error::ToSqlConversionFailure(Box::new(e))))?;
        let (t, id, reserved, metered, used) =
            (&p.ticket, &p.request_id, p.reserved, p.metered, p.used);
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db)?;
        let Some(mut g) = tx
            .query_row(
                "SELECT snapshot FROM session_goals WHERE session=?1 AND id=?2",
                params![t.session_id, t.goal_id],
                |r| decode(r.get(0)?),
            )
            .optional()
            .map_err(db)?
        else {
            return Ok(false);
        };
        if let Some(actual) = used {
            if let Some(replay) = settle(&tx, &mut g, p, actual, cost, sql_cost)? {
                return Ok(replay);
            }
        } else {
            if reserved == 0
                || g.revision != t.revision
                || g.turn_id.as_ref() != Some(&t.turn_id)
                || g.status != GoalStatus::Active
            {
                return Ok(false);
            }
            if exceeds_request_budget(&g, p, cost, now) {
                let sent: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM goal_requests WHERE goal=?1 AND turn=?2)",
                        params![g.id, t.turn_id],
                        |r| r.get(0),
                    )
                    .map_err(db)?;
                if !sent && t.turn_id.starts_with("turn-") {
                    g.turns = g.turns.saturating_sub(1);
                }

                g.status = GoalStatus::BudgetLimited;
                g.reason = "requestBudget".into();
            } else {
                let reserved = if metered {
                    g.contract.budget.tokens - g.tokens - g.unconfirmed_tokens
                } else {
                    reserved
                };
                if tx.execute("INSERT INTO goal_requests(goal,id,turn,revision,reserved,cost_held,price,provider,model,caller) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT DO NOTHING",params![g.id,id,t.turn_id,t.revision,reserved,sql_cost,price.map(encode).transpose()?,p.model.as_ref().map(|m|&m.provider),p.model.as_ref().map(|m|&m.id),p.caller.as_ref().unwrap_or(&t.session_id)]).map_err(db)?==0 {return Ok(false);}
                g.requests += 1;
                g.reserved_tokens += reserved;
                g.reserved_cost_micros = g.reserved_cost_micros.saturating_add(cost.unwrap_or(0));
            }
        }
        g.version += 1;
        g.updated_at = now;
        tx.execute(
            "UPDATE session_goals SET snapshot=?2,version=?3 WHERE id=?1",
            params![g.id, encode(&g)?, g.version],
        )
        .map_err(db)?;
        if used.is_none() && g.status == GoalStatus::BudgetLimited {
            event(&tx, &g, false)?;
        }
        tx.commit().map_err(db)?;
        Ok(used.is_some() || g.status == GoalStatus::Active)
    }
    /// Pricing recorded before dispatch, for settlement even after a settings change.
    pub fn goal_price(
        &self,
        goal: &str,
        request: &str,
    ) -> Result<Option<piarc_protocol::usage::ModelPrice>> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT price FROM goal_requests WHERE goal=?1 AND id=?2",
                params![goal, request],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?
            .flatten();
        raw.map(|s| {
            serde_json::from_str(&s).map_err(|e| {
                db(rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                ))
            })
        })
        .transpose()
    }
    /// Only reports from an admitted tool in the still-current execution may change progress.
    pub fn goal_report_bound(&self, g: &SessionGoal, call: &str) -> Result<bool> {
        self.conn.query_row("SELECT EXISTS(SELECT 1 FROM goal_tools WHERE goal=?1 AND turn=?2 AND caller=?3 AND call=?4 AND tool='GoalReport')",params![g.id,g.turn_id,g.session_id,call],|r|r.get(0)).map_err(db)
    }
    /// A model can nominate an existing observation. Its applicability is evaluated separately.
    pub fn goal_owns_observation(&self, root: &str, id: &str) -> Result<bool> {
        self.conn.query_row("SELECT EXISTS(SELECT 1 FROM verification_evidence WHERE root_session=?1 AND attempt=?2)",params![root,id],|r|r.get(0)).map_err(db)
    }
    /// Delegations admitted under this goal. Model-provided child links alone confer no ownership.
    pub fn goal_delegations(
        &self,
        id: &str,
    ) -> Result<std::collections::BTreeSet<(String, String)>> {
        let mut q = self
            .conn
            .prepare_cached("SELECT caller,call FROM goal_tools WHERE goal=?1 AND tool='Agent'")
            .map_err(db)?;
        q.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db)?
            .collect::<rusqlite::Result<_>>()
            .map_err(db)
    }
    /// Count a goal-owned tool before policy evaluation. The ordinary tool grant is still required.
    pub fn goal_tool_permit(
        &mut self,
        t: &GoalTicket,
        id: &str,
        tool: &str,
        caller: &str,
        now: i64,
    ) -> Result<bool> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db)?;
        let Some(mut g) = snapshot(&tx, &t.session_id)? else {
            return Ok(false);
        };
        if g.id != t.goal_id
            || g.revision != t.revision
            || g.turn_id.as_deref() != Some(&t.turn_id)
            || g.status != GoalStatus::Active
        {
            return Ok(false);
        }
        if g.tool_calls >= 120
            || g.started_at
                .is_none_or(|at| now >= at + i64::from(g.contract.budget.minutes) * 60000)
        {
            g.status = GoalStatus::BudgetLimited;
            g.reason = "toolBudget".into();
        } else {
            // The tool's own native confirmation and media credit ledger govern external jobs.
            if tx.execute("INSERT INTO goal_tools(goal,call,turn,tool,caller) VALUES(?1,?2,?3,?4,?5) ON CONFLICT DO NOTHING",params![g.id,id,t.turn_id,tool,caller]).map_err(db)?==0{return Ok(false);}
            g.tool_calls += 1;
        }
        g.version += 1;
        g.updated_at = now;
        tx.execute(
            "UPDATE session_goals SET version=?2,snapshot=?3 WHERE id=?1",
            params![g.id, g.version, encode(&g)?],
        )
        .map_err(db)?;
        if g.status == GoalStatus::BudgetLimited {
            event(&tx, &g, false)?;
        }
        tx.commit().map_err(db)?;
        Ok(g.status == GoalStatus::Active)
    }
    /// Crash recovery never resends an uncertain request.
    pub fn interrupt_goals(&mut self, now: i64) -> Result<()> {
        let rows = {
            let mut q=self.conn.prepare("SELECT snapshot FROM session_goals WHERE bound=1 AND json_extract(snapshot,'$.status') IN ('active','awaitingApproval','awaitingUserInput')").map_err(db)?;
            q.query_map([], |r| decode(r.get(0)?))
                .map_err(db)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db)?
        };
        for mut g in rows {
            let old = g.version;
            g.status = GoalStatus::Interrupted;
            g.turn_id = None;
            g.executing_since = None;
            g.reason = "runtimeInterrupted".into();
            g.updated_at = now;
            g.version += 1;
            self.write_goal(Some(old), &g, None, false)?;
        }
        Ok(())
    }
}

fn settle(
    tx: &Connection,
    g: &mut SessionGoal,
    p: &piarc_protocol::goal::GoalRequestParams,
    actual: u32,
    cost: Option<u64>,
    sql_cost: Option<i64>,
) -> Result<Option<bool>> {
    let (t, id) = (&p.ticket, &p.request_id);
    let prior:Option<(u32,Option<u32>,Option<i64>,bool)>=tx.query_row("SELECT reserved,used,cost_held,acknowledged FROM goal_requests WHERE goal=?1 AND id=?2 AND turn=?3 AND revision=?4",params![t.goal_id,id,t.turn_id,t.revision],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional().map_err(db)?;
    let Some((held, old, held_cost, acknowledged)) = prior else {
        return Ok(Some(false));
    };
    if let Some(old) = old {
        return Ok(Some(old == actual));
    }
    tx.execute(
        "UPDATE goal_requests SET used=?3,cost_used=?4 WHERE goal=?1 AND id=?2",
        params![t.goal_id, id, actual, sql_cost],
    )
    .map_err(db)?;
    g.tokens = g.tokens.saturating_add(actual);
    if acknowledged {
        g.unconfirmed_tokens = g.unconfirmed_tokens.saturating_sub(held);
    } else {
        g.reserved_tokens = g.reserved_tokens.saturating_sub(held);
    }
    g.reserved_cost_micros = g
        .reserved_cost_micros
        .saturating_sub(held_cost.and_then(|c| u64::try_from(c).ok()).unwrap_or(0));
    if let Some(cost) = cost {
        g.estimated_cost_micros = g.estimated_cost_micros.saturating_add(cost);
    } else {
        g.unpriced_requests += 1;
    }
    Ok(None)
}

fn exceeds_request_budget(
    g: &SessionGoal,
    p: &piarc_protocol::goal::GoalRequestParams,
    cost: Option<u64>,
    now: i64,
) -> bool {
    let (metered, reserved) = (p.metered, p.reserved);
    let deadline = g
        .started_at
        .unwrap_or(now)
        .saturating_add(i64::from(g.contract.budget.minutes) * 60_000);
    (metered && (g.contract.budget.strict_tokens || g.reserved_tokens > 0))
        || g.contract.budget.max_cost_micros.is_some_and(|limit| {
            cost.is_none_or(|cost| {
                g.estimated_cost_micros
                    .saturating_add(g.reserved_cost_micros)
                    .saturating_add(cost)
                    > limit
            })
        })
        || g.active_ms.saturating_add(
            g.executing_since
                .map_or(0, |t| now.saturating_sub(t).max(0)),
        ) >= 1_800_000
        || g.requests >= 32
        || now >= deadline
        || g.tokens
            .saturating_add(g.reserved_tokens)
            .saturating_add(g.unconfirmed_tokens)
            .saturating_add(reserved)
            > g.contract.budget.tokens
}
