//! Normalize the interactive create tool's compact fields into the same definition as the UI.
use super::calendar::invalid;
use crate::error::Result;
use jiff::{Timestamp, civil::Date};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Draft {
    resources: Option<piarc_protocol::automation::AutomationResources>,
    title: String,
    prompt: String,
    timezone: String,
    cadence: String,
    date: Option<String>,
    time: Option<String>,
    minutes: Option<u32>,
    weekdays: Option<Vec<String>>,
    month_day: Option<i8>,
    rrule: Option<String>,
    scope: Option<String>,
    worktree: Option<bool>,
    model: Option<piarc_protocol::session::ModelRef>,
    effort: Option<piarc_protocol::models::EffortLevel>,
    end: Option<piarc_protocol::automation::AutomationEnd>,
    notify: Option<piarc_protocol::automation::AutomationNotify>,
    permission: Option<piarc_protocol::automation::AutomationPermission>,
    budget: Option<piarc_protocol::automation::AutomationBudget>,
    misfire: Option<piarc_protocol::automation::AutomationMisfire>,
    overlap: Option<piarc_protocol::automation::AutomationOverlap>,
}
pub(crate) fn draft(input: Value, session: &str, now: i64) -> Result<Value> {
    let d: Draft = serde_json::from_value(input).map_err(invalid)?;
    let tz = jiff::tz::db().get(&d.timezone).map_err(invalid)?;
    let local = tz.to_datetime(Timestamp::from_millisecond(now).map_err(invalid)?);
    let mut date = match d.date {
        Some(s) => Date::strptime("%Y-%m-%d", s).map_err(invalid)?,
        None => local.date(),
    };
    let time = d.time.unwrap_or_else(|| {
        if d.cadence == "interval" {
            format!("{:02}:{:02}", local.hour(), local.minute())
        } else {
            "09:00".into()
        }
    });
    let trigger = match d.cadence.as_str() {
        "once" => json!({"kind":"once"}),
        "interval" => {
            json!({"kind":"interval","minutes":d.minutes.ok_or_else(||invalid("missing interval minutes"))?})
        }
        "custom" => {
            json!({"kind":"calendar","rrule":d.rrule.ok_or_else(||invalid("missing RRULE"))?})
        }
        "daily" => json!({"kind":"calendar","rrule":"FREQ=DAILY"}),
        "weekly" | "weekdays" => {
            let names = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
            let days = if d.cadence == "weekdays" {
                names[..5].iter().map(|v| (*v).to_owned()).collect()
            } else {
                d.weekdays.ok_or_else(|| invalid("choose weekdays"))?
            };
            if days.is_empty()
                || days.len() > 7
                || days.iter().any(|d| !names.contains(&d.as_str()))
            {
                return Err(invalid("invalid weekdays"));
            }
            while !days
                .iter()
                .any(|day| day == names[date.weekday().to_monday_zero_offset() as usize])
            {
                date = date.tomorrow().map_err(invalid)?;
            }
            json!({"kind":"calendar","rrule":format!("FREQ=WEEKLY;BYDAY={}",days.join(","))})
        }
        "monthly" => {
            let day = d.month_day.unwrap_or(date.day());
            if !(1..=31).contains(&day) {
                return Err(invalid("invalid month day"));
            }
            while date.day() != day {
                date = date.tomorrow().map_err(invalid)?;
            }
            json!({"kind":"calendar","rrule":format!("FREQ=MONTHLY;BYMONTHDAY={day}")})
        }
        _ => return Err(invalid("unsupported cadence")),
    };
    let target = match d.scope.as_deref() {
        Some("thread") if d.worktree != Some(true) && d.model.is_none() && d.effort.is_none() => {
            json!({"kind":"thread","sessionId":session})
        }
        None | Some("standalone") => {
            json!({"kind":"standalone","worktree":d.worktree.unwrap_or(false),"model":d.model,"effort":d.effort})
        }
        _ => return Err(invalid("invalid execution scope")),
    };
    let mut spec = json!({"title":d.title,"prompt":d.prompt,"schedule":{"start":format!("{date}T{time}"),"timezone":d.timezone,"trigger":trigger},"target":target,"end":d.end.unwrap_or_default()});
    for (name, val) in [
        ("resources", json!(d.resources)),
        ("notify", json!(d.notify)),
        ("permission", json!(d.permission)),
        ("budget", json!(d.budget)),
        ("overlap", json!(d.overlap)),
        ("misfire", json!(d.misfire)),
    ] {
        if !val.is_null() {
            spec[name] = val;
        }
    }
    Ok(json!({"action":"create","spec":spec}))
}
