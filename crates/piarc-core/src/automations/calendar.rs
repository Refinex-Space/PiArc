//! Local recurrence calculations shared by the scheduler, mutation validation and previews.
use crate::error::{Error, Result};
use jiff::civil::{Date, DateTime};
use jiff::tz::{AmbiguousOffset, TimeZone};
use jiff::{Span, Timestamp};
use piarc_protocol::automation::{AutomationEnd, AutomationSchedule, AutomationTrigger};
use std::collections::BTreeMap;

pub(super) fn invalid(message: impl ToString) -> Error {
    Error::InvalidArgument {
        field: "automation",
        reason: message.to_string(),
    }
}

#[derive(Clone, Copy)]
enum Frequency {
    Daily,
    Weekly,
    Monthly,
}

struct Calendar {
    frequency: Frequency,
    step: i32,
    days: u8,
    month_day: i8,
    count: Option<u32>,
    until: Option<i64>,
}
fn number(s: Option<&str>, default: u32, low: u32, high: u32) -> Result<u32> {
    let value = match s {
        None => default,
        Some(s) if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) => {
            s.parse().map_err(invalid)?
        }
        Some(_) => return Err(invalid("invalid RRULE number")),
    };
    (low..=high)
        .contains(&value)
        .then_some(value)
        .ok_or_else(|| invalid("RRULE value out of range"))
}
impl Calendar {
    fn parse(rule: &str, dt: DateTime) -> Result<Self> {
        if !rule.is_ascii() || rule.len() > 256 {
            return Err(invalid("invalid RRULE size"));
        }
        let upper = rule.to_ascii_uppercase();
        let mut fields = BTreeMap::new();
        for pair in upper.strip_prefix("RRULE:").unwrap_or(&upper).split(';') {
            let (k, v) = pair
                .split_once('=')
                .ok_or_else(|| invalid("invalid RRULE field"))?;
            if fields.insert(k, v).is_some() {
                return Err(invalid("duplicate RRULE field"));
            }
        }
        let frequency = match fields.remove("FREQ") {
            Some("DAILY") => Frequency::Daily,
            Some("WEEKLY") => Frequency::Weekly,
            Some("MONTHLY") => Frequency::Monthly,
            _ => return Err(invalid("unsupported recurrence frequency")),
        };
        let step = number(fields.remove("INTERVAL"), 1, 1, 366)? as i32;
        let start_day = dt.weekday().to_monday_zero_offset();
        let mut days = 1 << start_day;
        if let Some(list) = fields.remove("BYDAY") {
            if !matches!(frequency, Frequency::Weekly) {
                return Err(invalid("BYDAY requires WEEKLY"));
            }
            days = 0;
            for d in list.split(',') {
                let idx = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
                    .iter()
                    .position(|&w| w == d)
                    .ok_or_else(|| invalid("invalid weekday"))?;
                if days & (1 << idx) != 0 {
                    return Err(invalid("duplicate weekday"));
                }
                days |= 1 << idx;
            }
            if days & (1 << start_day) == 0 {
                return Err(invalid("start must match selected weekdays"));
            }
        }
        let month = fields.remove("BYMONTHDAY");
        if month.is_some() && !matches!(frequency, Frequency::Monthly) {
            return Err(invalid("BYMONTHDAY requires MONTHLY"));
        }
        let month_day = number(month, dt.day() as u32, 1, 31)? as i8;
        if month_day != dt.day()
            || number(fields.remove("BYHOUR"), dt.hour() as u32, 0, 23)? != dt.hour() as u32
            || number(fields.remove("BYMINUTE"), dt.minute() as u32, 0, 59)? != dt.minute() as u32
        {
            return Err(invalid("start must match the recurrence"));
        }
        let count = fields
            .remove("COUNT")
            .map(|s| number(Some(s), 1, 1, 10000))
            .transpose()?;
        let until = fields
            .remove("UNTIL")
            .map(|s| {
                let dt = DateTime::strptime("%Y%m%dT%H%M%SZ", s).map_err(invalid)?;
                Ok::<_, Error>(
                    TimeZone::UTC
                        .to_timestamp(dt)
                        .map_err(invalid)?
                        .as_millisecond(),
                )
            })
            .transpose()?;
        if !fields.is_empty() || (count.is_some() && until.is_some()) {
            return Err(invalid("unsupported or conflicting RRULE fields"));
        }
        Ok(Self {
            frequency,
            step,
            days,
            month_day,
            count,
            until,
        })
    }

    fn first_period(&self, from: Date, today: Date) -> Result<i32> {
        let days = from.until(today).map_err(invalid)?.get_days().max(0);
        let month_distance = (i32::from(today.year()) - i32::from(from.year())) * 12
            + i32::from(today.month())
            - i32::from(from.month());
        let weekday = i32::from(from.weekday().to_monday_zero_offset());
        Ok(if self.count.is_some() {
            0
        } else {
            match self.frequency {
                Frequency::Daily => days / self.step,
                Frequency::Weekly => (days + weekday) / (self.step * 7),
                Frequency::Monthly => month_distance.max(0) / self.step,
            }
        })
    }

    fn slots(
        &self,
        start: DateTime,
        zone: &TimeZone,
        after: i64,
        end: i64,
        limit: usize,
    ) -> Result<Vec<i64>> {
        let today = zone
            .to_datetime(Timestamp::from_millisecond(after).map_err(invalid)?)
            .date();
        let from = start.date();
        let weekday = i32::from(from.weekday().to_monday_zero_offset());
        let mut period = self.first_period(from, today)?;
        let end = self.until.unwrap_or(i64::MAX).min(end);
        let mut count = 0;
        let mut result = Vec::with_capacity(limit);
        // Counted rules have at most 10k valid dates. An impossible monthly recurrence is
        // bounded by the Gregorian cycle, rather than scanning indefinitely.
        let mut empty = 0;
        while result.len() < limit && empty <= 4800 {
            let i = period
                .checked_mul(self.step)
                .ok_or_else(|| invalid("recurrence out of range"))?;
            let day_delta = match self.frequency {
                Frequency::Weekly => i
                    .checked_mul(7)
                    .and_then(|v| v.checked_sub(weekday))
                    .ok_or_else(|| invalid("week out of range"))?,
                _ => i,
            };
            let base = match self.frequency {
                Frequency::Daily | Frequency::Weekly => {
                    from.checked_add(Span::new().days(day_delta))
                }
                Frequency::Monthly => from.first_of_month().checked_add(Span::new().months(i)),
            };
            let Ok(base) = base else { break };
            let mut yielded = false;
            for offset in 0..if matches!(self.frequency, Frequency::Weekly) {
                7
            } else {
                1
            } {
                let date = match self.frequency {
                    Frequency::Weekly if self.days & (1 << offset) == 0 => continue,
                    Frequency::Weekly => base
                        .checked_add(Span::new().days(offset))
                        .map_err(invalid)?,
                    Frequency::Monthly => {
                        match Date::new(base.year(), base.month(), self.month_day) {
                            Ok(d) => d,
                            Err(_) => continue,
                        }
                    }
                    Frequency::Daily => base,
                };
                if date < from {
                    continue;
                }
                let Some(ms) = instant(zone, date.to_datetime(start.time()))? else {
                    continue;
                };
                if ms > end {
                    return Ok(result);
                }
                yielded = true;
                count += 1;
                if self.count.is_some_and(|n| count > n) {
                    return Ok(result);
                }
                if ms >= after {
                    result.push(ms);
                    if result.len() == limit {
                        break;
                    }
                }
            }
            empty = if yielded { 0 } else { empty + 1 };
            period += 1;
        }
        Ok(result)
    }
}
fn instant(zone: &TimeZone, dt: DateTime) -> Result<Option<i64>> {
    let local = zone.to_ambiguous_timestamp(dt);
    if matches!(local.offset(), AmbiguousOffset::Gap { .. }) {
        return Ok(None);
    }
    Ok(Some(local.earlier().map_err(invalid)?.as_millisecond()))
}
fn end_bound(dt: DateTime, zone: &TimeZone, start: i64, stop: &AutomationEnd) -> Result<i64> {
    let mut end = i64::MAX;
    if let Some(s) = &stop.through_date {
        let day = Date::strptime("%Y-%m-%d", s).map_err(invalid)?;
        if day < dt.date() {
            return Err(invalid("end date precedes start"));
        }
        end = zone
            .to_ambiguous_timestamp(day.tomorrow().map_err(invalid)?.at(0, 0, 0, 0))
            .compatible()
            .map_err(invalid)?
            .as_millisecond()
            - 1;
    }
    if let Some(n) = stop.duration_minutes {
        if !(1..=525600).contains(&n) {
            return Err(invalid("invalid duration"));
        }
        end = end.min(start + i64::from(n) * 60000);
    }
    if stop.max_runs.is_some_and(|n| !(1..=10000).contains(&n)) {
        return Err(invalid("invalid run count"));
    }
    if let Some(c) = &stop.condition
        && (c.trim().is_empty()
            || c.len() > 1024
            || (stop.duration_minutes.is_none()
                && stop.max_runs.is_none()
                && stop.through_date.is_none()))
    {
        return Err(invalid("a stop condition needs a hard lifetime or count"));
    }
    Ok(end)
}
pub(super) fn expires(schedule: &AutomationSchedule, stop: &AutomationEnd) -> Result<i64> {
    let dt = DateTime::strptime("%Y-%m-%dT%H:%M", &schedule.start).map_err(invalid)?;
    let zone = jiff::tz::db().get(&schedule.timezone).map_err(invalid)?;
    let start = instant(&zone, dt)?.ok_or_else(|| invalid("invalid start"))?;
    end_bound(dt, &zone, start, stop)
}
pub(super) fn preview(
    schedule: &AutomationSchedule,
    stop: &AutomationEnd,
    after: i64,
    limit: usize,
) -> Result<Vec<i64>> {
    if !(1..=64).contains(&limit) || schedule.start.len() != 16 || schedule.timezone.len() > 100 {
        return Err(invalid("invalid schedule bounds"));
    }
    let dt = DateTime::strptime("%Y-%m-%dT%H:%M", &schedule.start).map_err(invalid)?;
    let zone = jiff::tz::db().get(&schedule.timezone).map_err(invalid)?;
    let start = instant(&zone, dt)?
        .ok_or_else(|| invalid("start time does not exist in this time zone"))?;
    let end = end_bound(dt, &zone, start, stop)?;
    let limit = limit.min(stop.max_runs.unwrap_or(u32::MAX) as usize);
    match &schedule.trigger {
        AutomationTrigger::Once => Ok((start >= after && start <= end)
            .then_some(start)
            .into_iter()
            .collect()),
        AutomationTrigger::Interval { minutes } => {
            if !(5..=10080).contains(minutes) {
                return Err(invalid("interval must be 5 to 10080 minutes"));
            }
            let step = i64::from(*minutes) * 60000;
            let distance = after.saturating_sub(start).max(0);
            let index = distance / step + i64::from(distance % step != 0);
            Ok((0..limit)
                .filter_map(|i| start.checked_add((index + i as i64).checked_mul(step)?))
                .take_while(|ms| *ms <= end)
                .collect())
        }
        AutomationTrigger::Calendar { rrule } => {
            Calendar::parse(rrule, dt)?.slots(dt, &zone, after, end, limit)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn at(s: &str) -> i64 {
        s.parse::<Timestamp>().unwrap().as_millisecond()
    }
    fn cal(start: &str, rule: &str) -> AutomationSchedule {
        AutomationSchedule {
            start: start.into(),
            timezone: "America/Los_Angeles".into(),
            trigger: AutomationTrigger::Calendar { rrule: rule.into() },
        }
    }
    #[test]
    fn folds_gaps_and_actual_intervals() {
        let end = AutomationEnd::default();
        assert_eq!(
            preview(&cal("2027-03-13T02:30", "FREQ=DAILY;COUNT=2"), &end, 0, 3).unwrap(),
            [at("2027-03-13T10:30Z"), at("2027-03-15T09:30Z")]
        );
        assert_eq!(
            preview(&cal("2027-11-07T01:30", "FREQ=DAILY"), &end, 0, 1).unwrap(),
            [at("2027-11-07T08:30Z")]
        );
        let mut schedule = cal("2027-03-13T09:00", "FREQ=DAILY");
        let days = preview(&schedule, &end, 0, 2).unwrap();
        schedule.trigger = AutomationTrigger::Interval { minutes: 1440 };
        let hours = preview(&schedule, &end, 0, 2).unwrap();
        assert_eq!(hours[1] - days[1], 3600000);
    }
    #[test]
    fn monthly_weekly_and_unsupported_rules() {
        let e = AutomationEnd::default();
        let a = at("2026-12-05T00:00Z");
        assert_eq!(
            preview(
                &cal("2026-12-04T09:00", "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR"),
                &e,
                a,
                2
            )
            .unwrap(),
            [at("2026-12-14T17:00Z"), at("2026-12-18T17:00Z")]
        );
        assert_eq!(
            preview(
                &cal("2026-12-31T09:00", "FREQ=MONTHLY;BYMONTHDAY=31"),
                &e,
                a,
                3
            )
            .unwrap()[2],
            at("2027-03-31T16:00Z")
        );
        for rule in [
            "FREQ=DAILY;BYSECOND=2",
            "FREQ=WEEKLY;BYDAY=MO",
            "FREQ=DAILY;COUNT=2;UNTIL=20261231T000000Z",
        ] {
            assert!(preview(&cal("2026-12-04T09:00", rule), &e, a, 1).is_err());
        }
    }
}
