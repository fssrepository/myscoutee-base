use super::notification_rule_schedule::{interval_spec, normalized_time};
use crate::{
    common::{bootstrap::Error, first_non_blank},
    domain::notifications::{NotificationRuleConfig as Rule, ParameterField, ScheduleSlot, Timing},
};
use chrono::{Datelike, NaiveDate};
use mongodb::bson::{self, Document, doc};

fn text(first: &str, fallback: &str) -> String {
    first_non_blank([first, fallback])
        .unwrap_or_default()
        .into()
}

fn interval_expression(amount: i64, unit: &str, clock: &str) -> String {
    let hour = clock[..2].parse::<u32>().unwrap();
    let minute = clock[3..].parse::<u32>().unwrap();
    match unit {
        "seconds" => format!("0/{amount} * * * * ?"),
        "minutes" => format!("0 0/{amount} * * * ?"),
        "hours" => format!("0 {minute} 0/{amount} * * ?"),
        "days" => format!("0 {minute} {hour} 1/{amount} * ?"),
        _ => format!("@every {amount} {unit} @ {clock}"),
    }
}

fn normalized_timing(mut t: Timing, trigger: &str) -> Timing {
    t.mode = t.mode.trim().to_ascii_lowercase();
    if !matches!(
        t.mode.as_str(),
        "immediate" | "delay" | "interval" | "yearly" | "manual"
    ) {
        t.mode = if trigger.trim() == "scheduled_process" {
            "interval"
        } else {
            "immediate"
        }
        .into();
    }
    t.delay_minutes = Some(t.delay_minutes.unwrap_or_default().max(0));
    let (amount, unit, seconds) = interval_spec(&t);
    t.interval_amount = Some(amount as i32);
    t.interval_unit = unit.into();
    // Clamp independently so overflowing seconds cannot shorten a valid minute interval.
    t.interval_seconds = Some(seconds.min(i64::from(i32::MAX)) as i32);
    t.interval_minutes = Some((1 + (seconds - 1) / 60).min(i64::from(i32::MAX)) as i32);
    t.month = Some(t.month.unwrap_or(1).clamp(1, 12));
    t.day_of_month = Some(t.day_of_month.unwrap_or(1).clamp(1, 31));
    t.time = normalized_time(&t.time).into();
    t.timezone = text(&t.timezone, "UTC");
    t.cron_expression = text(
        &t.cron_expression,
        &interval_expression(amount, unit, &t.time),
    );
    t
}

fn slot_cron(slot: &ScheduleSlot) -> String {
    let hour = slot.time[..2].parse::<u32>().unwrap();
    let minute = slot.time[3..].parse::<u32>().unwrap();
    let prefix = format!("0 {minute} {hour}");
    let date = NaiveDate::parse_from_str(&slot.date, "%Y-%m-%d").ok();
    let day = date.map_or(1, |d| d.day());
    let month = date.map_or(1, |d| d.month());
    match slot.frequency.as_str() {
        "weekly" | "bi-weekly" => format!("{prefix} ? * {}", slot.day_of_week.unwrap_or(1) % 7 + 1),
        "monthly" => format!("{prefix} {day} * ?"),
        "one-time" if date.is_some() => format!("{prefix} {day} {month} ?"),
        "yearly" => format!("{prefix} {day} {month} ?"),
        _ => format!("{prefix} * * ?"),
    }
}

fn normalized_slots(mut inputs: Vec<Option<ScheduleSlot>>, timing: &Timing) -> Vec<ScheduleSlot> {
    if inputs.is_empty() && !matches!(timing.mode.as_str(), "interval" | "yearly" | "manual") {
        inputs.push(Some(ScheduleSlot {
            id: "run-window-default".into(),
            frequency: "daily".into(),
            time: timing.time.clone(),
            timezone: timing.timezone.clone(),
            ..Default::default()
        }))
    }
    inputs
        .into_iter()
        .enumerate()
        .map(|(i, input)| {
            let mut slot = input.unwrap_or_default();
            slot.id = text(&slot.id, &format!("run-window-{}", i + 1));
            slot.frequency = slot.frequency.trim().to_ascii_lowercase();
            if !matches!(
                slot.frequency.as_str(),
                "one-time" | "daily" | "weekly" | "bi-weekly" | "monthly" | "yearly"
            ) {
                slot.frequency = "daily".into()
            }
            slot.date = slot.date.trim().into();
            slot.action_key = slot.action_key.trim().into();
            slot.day_of_week = Some(slot.day_of_week.unwrap_or(1).clamp(1, 7));
            slot.enabled = Some(slot.enabled != Some(false));
            slot.time = normalized_time(&slot.time).into();
            slot.timezone = text(&slot.timezone, "UTC");
            slot.cron_expression = text(&slot.cron_expression, &slot_cron(&slot));
            slot
        })
        .collect()
}

fn i18n_segment(group: &str) -> String {
    let mut out = String::new();
    let mut previous_lower = false;
    for ch in group.chars() {
        if ch.is_ascii_alphanumeric() {
            if ch.is_ascii_uppercase() && previous_lower {
                out.push('.')
            }
            out.push(ch.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('.') {
            out.push('.')
        }
        previous_lower = ch.is_ascii_lowercase() || ch.is_ascii_digit();
    }
    out.trim_end_matches('.').into()
}

fn normalized_parameters(src: Vec<ParameterField>) -> Vec<Document> {
    src.into_iter()
        .filter(|f| !f.key.trim().is_empty())
        .map(|f| {
            let key = f.key.trim();
            let options: Vec<_> = f.options.into_iter().map(|o| {
                doc! {"value": o.value, "label": o.label, "labelKey": o.label_key}
            }).collect();
            let mut value = doc! {
                "key": key,
                "label": text(&f.label, key),
                "labelKey": text(&f.label_key, &format!("admin.params.field.{key}")),
                "group": text(&f.group, "General"),
                "groupKey": text(&f.group_key, &format!("admin.params.group.{}", i18n_segment(&f.group))),
                "unit": f.unit.trim(),
                "strategy": f.strategy.trim(),
                "strategyKey": f.strategy_key.trim(),
                "readOnly": f.read_only == Some(true),
                "options": options,
            };
            if f.value_type.trim() == "text" {
                value.insert("valueType", "text");
                value.insert("textValue", f.text_value.trim());
            } else {
                value.insert("valueType", "number");
                value.insert("numberValue", f.number_value.filter(|n| n.is_finite()).unwrap_or_default());
            }
            value
        })
        .collect()
}

// The worker owns runtime and history, even if an administrator submits a full row.
pub(super) fn editable_fields(
    current: &Rule,
    src: Rule,
    manageable: bool,
) -> Result<Document, Error> {
    let channels = src.channels.unwrap_or_default();
    let message = src.message.unwrap_or_default();
    let timing = normalized_timing(src.timing.unwrap_or_default(), &src.trigger_kind);
    let slots = normalized_slots(src.schedule_slots, &timing);
    let mut fields = doc! {
        "label": text(&src.label, &current.label),
        "category": text(&src.category, &current.category),
        "description": src.description.trim(),
        "actionKey": text(&src.action_key, &current.action_key),
        "triggerKind": text(&src.trigger_kind, &current.trigger_kind),
        "enabled": src.enabled == Some(true),
        "manualRunEnabled": src.manual_run_enabled == Some(true),
        "adminManageable": src.admin_manageable.or(current.admin_manageable).unwrap_or(manageable),
        "priority": src.priority.or(current.priority).unwrap_or(1000),
        "channels": {
            "pushEnabled": channels.push_enabled == Some(true),
            "emailEnabled": channels.email_enabled == Some(true),
            "inAppEnabled": channels.in_app_enabled == Some(true),
            "supportChatEnabled": channels.support_chat_enabled == Some(true)
        },
        "timing": bson::to_document(&timing)?,
        "scheduleSlots": bson::to_bson(&slots)?,
        "message": {
            "pushTitle": message.push_title.trim(),
            "pushBody": message.push_body.trim(),
            "emailTemplateKey": message.email_template_key.trim(),
            "emailBody": message.email_body.trim(),
            "emailSubject": message.email_subject.trim(),
            "ctaPath": text(&message.cta_path, "/game")
        },
    };
    if !src.parameters.is_empty() {
        fields.insert("parameters", normalized_parameters(src.parameters));
    }
    Ok(fields)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_intervals_preserve_each_legacy_unit_independently() {
        for (amount, unit, expected_minutes) in [
            (100, "years", 52_560_000), (i32::MAX, "years", i32::MAX),
            (i32::MAX, "minutes", i32::MAX)
        ] {
            let t = normalized_timing(Timing {
                interval_amount: Some(amount), interval_unit: unit.into(), ..Default::default()
            }, "scheduled_process");
            assert_eq!(t.interval_amount, Some(amount));
            assert_eq!(t.interval_seconds, Some(i32::MAX));
            assert_eq!(t.interval_minutes, Some(expected_minutes));
        }
        let t = normalized_timing(Timing { interval_minutes: Some(i32::MAX), ..Default::default() }, "");
        assert_eq!(t.interval_minutes, Some(i32::MAX));
        assert_eq!(t.interval_seconds, Some(i32::MAX));
    }

    #[test]
    fn timing_defaults_and_slot_expressions() {
        let timing = normalized_timing(Timing::default(), "other");
        assert_eq!(timing.mode, "immediate");
        let fallback = normalized_slots(vec![], &timing);
        assert_eq!(fallback[0].id, "run-window-default");
        let undated = ScheduleSlot { frequency: "one-time".into(), ..Default::default() };
        assert_eq!(normalized_slots(vec![Some(undated)], &timing)[0].cron_expression, "0 0 9 * * ?");
        assert!(normalized_slots(vec![], &Timing { mode: "manual".into(), ..Default::default() }).is_empty());
        for (unit, expected) in [
            ("seconds", "0/2 * * * * ?"), ("minutes", "0 0/2 * * * ?"),
            ("hours", "0 5 0/2 * * ?"), ("days", "0 5 7 1/2 * ?"),
        ] {
            let input = Timing { mode:"interval".into(), interval_amount:Some(2),
                interval_unit:unit.into(), time:"07:05".into(), ..Default::default() };
            assert_eq!(normalized_timing(input, "").cron_expression, expected);
        }
        for (frequency, expected) in [
            ("monthly", "0 0 9 23 * ?"), ("one-time", "0 0 9 23 2 ?"),
            ("yearly", "0 0 9 23 2 ?"), ("unknown", "0 0 9 * * ?"),
        ] {
            let slot = ScheduleSlot { frequency:frequency.into(), date:"2026-02-23".into(), ..Default::default() };
            let slots = normalized_slots(vec![Some(slot)], &timing);
            assert_eq!(slots[0].cron_expression, expected);
        }
    }

    #[test]
    fn edits_normalize_parameter_keys_options_and_types() {
        let src: Rule = serde_json::from_value(serde_json::json!({"parameters":[
            {"key":" "},
            {"key":" field ","group":" #HTTP  Status2Code-- ", "valueType":" text ", "textValue":" value ",
             "options":[{"value":"v","label":"V","labelKey":"option.v"}]},
            {"key":"n", "group":"dailyLimit", "readOnly":true}
        ]})).unwrap();
        let fields = editable_fields(&Rule::default(), src, false).unwrap();
        let parameters = fields.get_array("parameters").unwrap();
        assert_eq!(parameters.len(), 2);
        let text = parameters[0].as_document().unwrap();
        assert_eq!(text.get_str("labelKey"), Ok("admin.params.field.field"));
        assert_eq!(text.get_str("groupKey"), Ok("admin.params.group.http.status2.code"));
        assert_eq!(text.get_str("textValue"), Ok("value"));
        assert_eq!(text.get_array("options").unwrap()[0].as_document().unwrap().get_str("labelKey"), Ok("option.v"));
        let number = parameters[1].as_document().unwrap();
        assert_eq!(number.get_str("groupKey"), Ok("admin.params.group.daily.limit"));
        assert_eq!(number.get_f64("numberValue"), Ok(0.0));
        assert_eq!(number.get_bool("readOnly"), Ok(true));
    }

    #[test]
    fn rule_edit() {
        let current = Rule {
            label: "existing".into(),
            ..Default::default()
        };
        let src = Rule {
            base_group_id: Some("other".into()),
            created_user: "other".into(),
            run_state: Some(Default::default()),
            trigger_kind: "scheduled_process".into(),
            timing: Some(Timing {
                interval_amount: Some(2),
                interval_unit: "weeks".into(),
                time: "14:35".into(),
                ..Default::default()
            }),
            schedule_slots: vec![Some(ScheduleSlot {
                frequency: "bi-weekly".into(),
                day_of_week: Some(4),
                time: "14:35".into(),
                ..Default::default()
            })],
            ..Default::default()
        };
        let fields = editable_fields(&current, src, true).unwrap();
        for key in [
            "baseGroupId",
            "createdUser",
            "runState",
            "runHistory",
            "parameters",
        ] {
            assert!(!fields.contains_key(key), "edit overwrites {key}");
        }
        assert_eq!(fields.get_str("label").unwrap(), "existing");
        let timing = fields.get_document("timing").unwrap();
        assert_eq!(timing.get_str("mode").unwrap(), "interval");
        assert_eq!(timing.get_i32("intervalSeconds").unwrap(), 1209600);
        assert_eq!(timing.get_i32("intervalMinutes").unwrap(), 20160);
        assert_eq!(
            timing.get_str("cronExpression").unwrap(),
            "@every 2 weeks @ 14:35"
        );
        let slots = fields.get_array("scheduleSlots").unwrap();
        assert_eq!(slots.len(), 1);
        assert_eq!(
            slots[0]
                .as_document()
                .unwrap()
                .get_str("cronExpression")
                .unwrap(),
            "0 35 14 ? * 5"
        );
    }
}
