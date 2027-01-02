use crate::common::resolve_local_time;
use crate::{
    common::{iso, parse_exact_instant},
    domain::notifications::{NotificationRuleConfig, ScheduleSlot, Timing},
};
use chrono::{
    DateTime, Datelike, Days, Duration, Months, NaiveDate, NaiveTime, Offset, Timelike, Utc,
};
use chrono_tz::Tz;
use time::OffsetDateTime;

fn instant(t: OffsetDateTime) -> DateTime<Utc> {
    DateTime::from_timestamp(t.unix_timestamp(), t.nanosecond()).expect("time date fits chrono")
}
pub(super) fn normalized_time(text: &str) -> &str {
    let s = text.trim();
    let valid = matches!(
        s.as_bytes(),
        [b'0'..=b'9', b'0'..=b'9', b':', b'0'..=b'9', b'0'..=b'9']
    );
    if valid { s } else { "09:00" }
}
fn clock(zone: &str, text: &str) -> Option<(Tz, NaiveTime)> {
    let zone = match zone.trim() {
        "" => Tz::UTC,
        s => s.parse().ok()?,
    };
    let time = NaiveTime::parse_from_str(normalized_time(text), "%H:%M").ok()?;
    Some((zone, time))
}

fn safe_date(year: i32, month: u32, day: u32) -> Option<NaiveDate> {
    (1..=day.clamp(1, 31))
        .rev()
        .find_map(|day| NaiveDate::from_ymd_opt(year, month, day))
}
fn weekday(day: NaiveDate, day_of_week: i32) -> Option<NaiveDate> {
    day.checked_add_signed(Duration::days(
        i64::from(day_of_week.clamp(1, 7)) - i64::from(day.weekday().number_from_monday()),
    ))
}

fn slot_occurrence(slot: &ScheduleSlot, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if slot.enabled == Some(false) {
        return None;
    }
    let (zone, time) = clock(&slot.timezone, &slot.time)?;
    let today = now.with_timezone(&zone).date_naive();
    let date = NaiveDate::parse_from_str(slot.date.trim(), "%Y-%m-%d").ok();
    let at = |day: NaiveDate| resolve_local_time(day.and_time(time), zone, None);
    let frequency = slot.frequency.trim().to_ascii_lowercase();
    match frequency.as_str() {
        "one-time" => at(date?),
        "weekly" | "bi-weekly" => {
            let n = slot.day_of_week.unwrap_or(1);
            let mut day = weekday(today, n)?;
            if at(day)? > now {
                day = day.checked_sub_days(Days::new(7))?
            }
            if frequency == "bi-weekly" {
                let anchor = weekday(date.unwrap_or(NaiveDate::from_ymd_opt(2026, 1, 5)?), n)?;
                if (day - anchor).num_weeks().rem_euclid(2) != 0 {
                    day = day.checked_sub_days(Days::new(7))?
                }
            }
            at(day)
        }
        "monthly" | "yearly" => {
            let yearly = frequency == "yearly";
            let occurrence = |base: NaiveDate| {
                let month = if yearly {
                    date.map_or(1, |d| d.month())
                } else {
                    base.month()
                };
                at(safe_date(base.year(), month, date.map_or(1, |d| d.day()))?)
            };
            let current = occurrence(today)?;
            if current > now {
                occurrence(today.checked_sub_months(Months::new(if yearly { 12 } else { 1 }))?)
            } else {
                Some(current)
            }
        }
        _ => {
            let current = at(today)?;
            if current > now {
                at(today.pred_opt()?)
            } else {
                Some(current)
            }
        }
    }
}

pub(super) fn interval_spec(t: &Timing) -> (i64, &'static str, i32) {
    const UNITS: [(&str, i64); 7] = [
        ("years", 31536000),
        ("months", 2592000),
        ("weeks", 604800),
        ("days", 86400),
        ("hours", 3600),
        ("minutes", 60),
        ("seconds", 1),
    ];
    if let Some(amount) = t.interval_amount.filter(|v| *v > 0) {
        if let Some((name, size)) = UNITS
            .iter()
            .find(|(name, _)| *name == t.interval_unit.trim())
        {
            return (
                amount.into(),
                name,
                amount.wrapping_mul(*size as i32).max(1),
            );
        }
    }
    let seconds = t
        .interval_seconds
        .map(i64::from)
        .unwrap_or_else(|| i64::from(t.interval_minutes.unwrap_or(60).max(1)) * 60)
        .max(1);
    // Seconds are the fallback when no larger unit divides the interval.
    for (name, size) in UNITS.into_iter().take(UNITS.len() - 1) {
        if seconds % size == 0 {
            return (seconds / size, name, (seconds as i32).max(1));
        }
    }
    (seconds, "seconds", (seconds as i32).max(1))
}
fn next_interval(t: &Timing, last: DateTime<Utc>, zone: Tz) -> Option<DateTime<Utc>> {
    let (amount, unit, _) = interval_spec(t);
    let local = last.with_timezone(&zone);
    let wall = local.naive_local();
    let next = match unit {
        "seconds" => return last.checked_add_signed(Duration::try_seconds(amount)?),
        "minutes" => {
            return last
                .with_second(0)?
                .with_nanosecond(0)?
                .checked_add_signed(Duration::try_minutes(amount)?);
        }
        "hours" => return last.checked_add_signed(Duration::try_hours(amount)?),
        "days" | "weeks" => wall.checked_add_days(Days::new(
            amount as u64 * if unit == "weeks" { 7 } else { 1 },
        ))?,
        _ => wall.checked_add_months(Months::new(
            (amount * if unit == "years" { 12 } else { 1 })
                .try_into()
                .ok()?,
        ))?,
    };
    resolve_local_time(next, zone, Some(local.offset().fix().local_minus_utc()))
}

pub(super) fn last_run(rule: &NotificationRuleConfig) -> &str {
    rule.run_state
        .as_ref()
        .map_or("", |s| s.last_run_at_iso.trim())
}
fn next_run(t: &Timing, last: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let (zone, time) = clock(&t.timezone, &t.time)?;
    match t.mode.trim().to_ascii_lowercase().as_str() {
        "interval" => match last {
            Some(last) => next_interval(t, last, zone),
            None => Some(now),
        },
        "yearly" => {
            let day = safe_date(
                now.with_timezone(&zone).year(),
                t.month.unwrap_or(1).clamp(1, 12) as u32,
                t.day_of_month.unwrap_or(1).clamp(1, 31) as u32,
            )?;
            resolve_local_time(day.and_time(time), zone, None)
        }
        _ => None,
    }
}
pub fn next_scheduled_run_at_iso(rule: &NotificationRuleConfig, now: OffsetDateTime) -> String {
    if rule.enabled != Some(true) || rule.schedule_slots.iter().flatten().next().is_some() {
        return String::new();
    }
    rule.timing
        .as_ref()
        .and_then(|t| {
            next_run(
                t,
                parse_exact_instant(last_run(rule)).map(instant),
                instant(now),
            )
        })
        .and_then(|t| {
            OffsetDateTime::from_unix_timestamp(t.timestamp())
                .ok()?
                .replace_nanosecond(t.timestamp_subsec_nanos())
                .ok()
        })
        .map(iso)
        .unwrap_or_default()
}

pub fn is_scheduled_rule_due(rule: &NotificationRuleConfig, now: OffsetDateTime) -> bool {
    if rule.enabled != Some(true)
        || !matches!(rule.trigger_kind.trim(), "scheduled_process" | "timed")
    {
        return false;
    }
    let now = instant(now);
    let last = parse_exact_instant(last_run(rule)).map(instant);
    let due = |occ: Option<DateTime<Utc>>| {
        occ.is_some_and(|at| at <= now && last.is_none_or(|last| last < at))
    };
    let start = rule.run_state.as_ref().and_then(|state| state.schedule_starts_at_iso.as_deref())
        .map(|s| parse_exact_instant(s).map(instant));
    let slot_due = |slot: &ScheduleSlot| {
        slot_occurrence(slot, now).is_some_and(|at| due(Some(at))
            && start.is_none_or(|value| value.is_some_and(|start| at >= start)))
    };
    let mut slots = rule.schedule_slots.iter().flatten().peekable();
    if slots.peek().is_some() {
        return slots.any(slot_due);
    }
    let default = Timing::default();
    let t = rule.timing.as_ref().unwrap_or(&default);
    match t.mode.trim().to_ascii_lowercase().as_str() {
        "interval" => clock(&t.timezone, &t.time).is_some_and(|(zone, time)| {
            now.with_timezone(&zone).time() >= time
                && next_run(t, last, now).is_some_and(|n| n <= now)
        }),
        "yearly" => due(next_run(t, last, now)),
        "manual" => false,
        _ => slot_due(&ScheduleSlot {
            time: t.time.clone(),
            timezone: t.timezone.clone(),
            ..Default::default()
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::notifications::RunState;
    #[test]
    fn weekly_slots_respect_installation_and_last_run() {
        let wednesday = "2026-12-30T03:00:00Z";
        let at = parse_exact_instant(wednesday).unwrap();
        let mut rule = NotificationRuleConfig {
            enabled: Some(true),
            trigger_kind: "scheduled_process".into(),
            schedule_slots: vec![Some(ScheduleSlot {
                frequency: "weekly".into(), day_of_week: Some(3), time: "03:00".into(),
                ..Default::default()
            })],
            ..Default::default()
        };
        assert!(is_scheduled_rule_due(&rule, at));
        for (start, due) in [("", false), ("bad", false), ("2026-12-30T03:00:00.001Z", false),
                             ("2026-12-29T03:00:00Z", true), (wednesday, true)] {
            rule.run_state = Some(RunState {
                schedule_starts_at_iso: Some(start.into()), ..Default::default()
            });
            assert_eq!(is_scheduled_rule_due(&rule, at), due);
        }
        let state = rule.run_state.as_mut().unwrap();
        assert!(serde_json::to_value(&*state).unwrap().get("scheduleStartsAtIso").is_none());
        state.last_run_at_iso = wednesday.into();
        assert!(!is_scheduled_rule_due(&rule, at + time::Duration::days(6)));
        assert!(is_scheduled_rule_due(&rule, at + time::Duration::weeks(1)));
    }

    #[test]
    fn slots_clamp_month_ends_and_use_the_latest_occurrence() {
        let now = parse_exact_instant("2026-03-01T02:00:00Z").unwrap();
        let mut rule = NotificationRuleConfig {
            enabled: Some(true),
            trigger_kind: "timed".into(),
            run_state: Some(RunState {
                last_run_at_iso: "2026-02-27T23:59:59Z".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        for (frequency, date, expected) in [
            ("one-time", "2026-02-30", false), ("one-time", "2026-02-28", true),
            ("one-time", "2026-03-02", false), ("bi-weekly", "2026-02-28", true),
            ("bi-weekly", "2026-02-21", false), ("yearly", "2024-02-29", true),
            ("yearly", "2025-03-02", false), ("monthly", "2026-01-31", true),
            ("monthly", "2026-01-01", false), ("daily", "", true),
        ] {
            rule.schedule_slots = vec![None, Some(ScheduleSlot {
                enabled: Some(false), ..Default::default()
            }), Some(ScheduleSlot {
                frequency: frequency.into(), date: date.into(), day_of_week: Some(6),
                time: "03:00".into(), ..Default::default()
            })];
            assert_eq!(is_scheduled_rule_due(&rule, now), expected, "{frequency} {date}");
            assert_eq!(next_scheduled_run_at_iso(&rule, now), "");
        }
        rule.schedule_slots.clear();
        rule.timing = Some(Timing { time: "02:00".into(), ..Default::default() });
        assert!(is_scheduled_rule_due(&rule, now));
        rule.timing = Some(Timing {
            mode: "yearly".into(), month: Some(2), day_of_month: Some(29), ..Default::default()
        });
        assert!(is_scheduled_rule_due(&rule, now));
        assert_eq!(next_scheduled_run_at_iso(&rule, now), "2026-02-28T09:00:00Z");
        rule.timing = Some(Timing { mode: "manual".into(), ..Default::default() });
        assert_eq!(next_scheduled_run_at_iso(&rule, now), "");
        assert!(!is_scheduled_rule_due(&rule, now));
    }

    #[test]
    fn intervals_preserve_prior_offset_and_ignore_invalid_rules() {
        let now = parse_exact_instant("2026-10-25T01:30:00Z").unwrap();
        let mut rule = NotificationRuleConfig::default();
        assert!(!is_scheduled_rule_due(&rule, now));
        assert_eq!(next_scheduled_run_at_iso(&rule, now), "");
        rule.enabled = Some(true);
        assert!(!is_scheduled_rule_due(&rule, now));
        rule.trigger_kind = "timed".into();
        rule.timing = Some(Timing {
            mode: "interval".into(), timezone: "Europe/Bratislava".into(),
            interval_unit: "weeks".into(), interval_amount: Some(52), ..Default::default()
        });
        assert!(!is_scheduled_rule_due(&rule, now));
        rule.timing.as_mut().unwrap().time = "00:00".into();
        assert!(is_scheduled_rule_due(&rule, now));
        rule.run_state = Some(RunState {
            last_run_at_iso: "2025-10-26T01:30:00Z".into(), ..Default::default()
        });
        assert!(!is_scheduled_rule_due(&rule, now - time::Duration::hours(1)));
        assert!(is_scheduled_rule_due(&rule, now));
        for unit in ["days", "months", "years"] {
            let timing = rule.timing.as_mut().unwrap();
            timing.interval_amount = Some(i32::MAX);
            timing.interval_unit = unit.into();
            assert_eq!(next_scheduled_run_at_iso(&rule, now), "");
            assert!(!is_scheduled_rule_due(&rule, now));
        }
        rule.timing.as_mut().unwrap().timezone = "Bad/Zone".into();
        assert_eq!(next_scheduled_run_at_iso(&rule, now), "");
        assert!(!is_scheduled_rule_due(&rule, now));
        assert_eq!(interval_spec(&Timing {
            interval_amount: Some(1), interval_unit: "invalid".into(), interval_seconds: Some(9),
            ..Default::default()
        }), (9, "seconds", 9));
        assert_eq!(interval_spec(&Timing::default()), (1, "hours", 3600));
    }

    #[test]
    fn scheduled_run_boundary() {
        for (zone, unit, last, next) in [
            ("UTC", "seconds", "2026-09-02T06:49:51Z", "2026-09-02T06:49:52Z"),
            ("UTC", "hours", "2026-09-02T06:49:51Z", "2026-09-02T07:49:51Z"),
            ("UTC", "weeks", "2026-09-02T06:49:51Z", "2026-09-09T06:49:51Z"),
            ("UTC", "years", "2024-02-29T06:49:51Z", "2025-02-28T06:49:51Z"),
            (
                "UTC",
                "minutes",
                "2026-09-02T06:49:51.458Z",
                "2026-09-02T06:50:00Z",
            ),
            (
                "Europe/Budapest",
                "days",
                "2026-03-28T08:00:00Z",
                "2026-03-29T07:00:00Z",
            ),
            (
                "UTC",
                "months",
                "2026-01-31T02:00:00Z",
                "2026-02-28T02:00:00Z",
            ),
        ] {
            let rule = NotificationRuleConfig {
                enabled: Some(true),
                trigger_kind: "timed".into(),
                timing: Some(Timing {
                    mode: "interval".into(),
                    time: "00:00".into(),
                    timezone: zone.into(),
                    interval_amount: Some(1),
                    interval_unit: unit.into(),
                    ..Default::default()
                }),
                run_state: Some(RunState {
                    last_run_at_iso: last.into(),
                    ..Default::default()
                }),
                ..Default::default()
            };
            let at = parse_exact_instant(next).unwrap();
            assert_eq!(next_scheduled_run_at_iso(&rule, at), next);
            assert!(!is_scheduled_rule_due(
                &rule,
                at - time::Duration::NANOSECOND
            ));
            assert!(is_scheduled_rule_due(&rule, at))
        }
    }
}
