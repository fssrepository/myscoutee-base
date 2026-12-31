package service

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

func normalizedTime(value string) string {
	if s := strings.TrimSpace(value); clockPattern.MatchString(s) {
		return s
	}
	return "09:00"
}

func intervalExpression(amount int, unit, clock string) string {
	hour, _ := strconv.Atoi(clock[:2])
	minute, _ := strconv.Atoi(clock[3:])
	switch unit {
	case "seconds":
		return fmt.Sprintf("0/%d * * * * ?", amount)
	case "minutes":
		return fmt.Sprintf("0 0/%d * * * ?", amount)
	case "hours":
		return fmt.Sprintf("0 %d 0/%d * * ?", minute, amount)
	case "days":
		return fmt.Sprintf("0 %d %d 1/%d * ?", minute, hour, amount)
	default:
		return fmt.Sprintf("@every %d %s @ %s", amount, unit, clock)
	}
}

func normalizedTiming(source *document.Timing, trigger string) document.Timing {
	var t document.Timing
	if source != nil {
		t = *source
	}
	t.Mode = strings.ToLower(strings.TrimSpace(t.Mode))
	switch t.Mode {
	case "immediate", "delay", "interval", "yearly", "manual":
	default:
		t.Mode = "immediate"
		if strings.TrimSpace(trigger) == "scheduled_process" {
			t.Mode = "interval"
		}
	}
	t.DelayMinutes = new(int32(max(0, scheduleNumber(t.DelayMinutes, 0))))
	amount, unit, seconds := intervalSpec(&t)
	t.IntervalAmount, t.IntervalUnit = new(int32(amount)), unit
	// Store both legacy fields independently so a large interval cannot wrap to one second.
	t.IntervalSeconds = new(int32(min(seconds, math.MaxInt32)))
	t.IntervalMinutes = new(int32(min(1+(seconds-1)/60, math.MaxInt32)))
	t.Month = new(int32(min(12, max(1, scheduleNumber(t.Month, 1)))))
	t.DayOfMonth = new(int32(min(31, max(1, scheduleNumber(t.DayOfMonth, 1)))))
	t.Time = normalizedTime(t.Time)
	t.Timezone = util.FirstNonBlank(t.Timezone, "UTC")
	t.CronExpression = util.FirstNonBlank(t.CronExpression, intervalExpression(amount, unit, t.Time))
	return t
}

func slotCron(slot document.ScheduleSlot) string {
	hour, _ := strconv.Atoi(slot.Time[:2])
	minute, _ := strconv.Atoi(slot.Time[3:])
	prefix := fmt.Sprintf("0 %d %d", minute, hour)
	date, err := time.Parse(time.DateOnly, slot.Date)
	switch slot.Frequency {
	case "weekly", "bi-weekly":
		return fmt.Sprintf("%s ? * %d", prefix, *slot.DayOfWeek%7+1)
	case "monthly":
		return fmt.Sprintf("%s %d * ?", prefix, date.Day())
	case "one-time", "yearly":
		if err == nil || slot.Frequency == "yearly" {
			return fmt.Sprintf("%s %d %d ?", prefix, date.Day(), date.Month())
		}
	}
	return prefix + " * * ?"
}

func normalizedSlots(rule *document.NotificationRuleConfig, t *document.Timing) []document.ScheduleSlot {
	inputs := rule.ScheduleSlots
	if len(inputs) == 0 {
		inputs = scheduleSlots(rule, t)
	}
	result := make([]document.ScheduleSlot, 0, len(inputs))
	for i, item := range inputs {
		var slot document.ScheduleSlot
		if item != nil {
			slot = *item
		}
		slot.ID = util.FirstNonBlank(slot.ID, fmt.Sprintf("run-window-%d", i+1))
		if len(rule.ScheduleSlots) == 0 {
			slot.ID = "run-window-default"
		}
		slot.Frequency = strings.ToLower(strings.TrimSpace(slot.Frequency))
		switch slot.Frequency {
		case "one-time", "daily", "weekly", "bi-weekly", "monthly", "yearly":
		default:
			slot.Frequency = "daily"
		}
		slot.Date, slot.ActionKey = strings.TrimSpace(slot.Date), strings.TrimSpace(slot.ActionKey)
		slot.DayOfWeek = new(int32(min(7, max(1, scheduleNumber(slot.DayOfWeek, 1)))))
		slot.Enabled = new(slot.Enabled == nil || *slot.Enabled)
		slot.Time = normalizedTime(slot.Time)
		slot.Timezone = util.FirstNonBlank(slot.Timezone, "UTC")
		slot.CronExpression = util.FirstNonBlank(slot.CronExpression, slotCron(slot))
		result = append(result, slot)
	}
	return result
}

var (
	wordBoundary = regexp.MustCompile("([a-z0-9])([A-Z])")
	nonWord      = regexp.MustCompile("[^a-zA-Z0-9]+")
)

func normalizedParameters(fields []document.ParameterField) []bson.M {
	result := make([]bson.M, 0, len(fields))
	for _, f := range fields {
		key := strings.TrimSpace(f.Key)
		if key == "" {
			continue
		}
		words := wordBoundary.ReplaceAllString(f.Group, "$1.$2")
		segment := strings.ToLower(strings.Trim(nonWord.ReplaceAllString(words, "."), "."))
		if f.Options == nil {
			f.Options = []document.ParameterOption{}
		}
		value := bson.M{
			"key": key, "label": util.FirstNonBlank(f.Label, key),
			"labelKey": util.FirstNonBlank(f.LabelKey, "admin.params.field."+key),
			"group":    util.FirstNonBlank(f.Group, "General"),
			"groupKey": util.FirstNonBlank(f.GroupKey, "admin.params.group."+segment),
			"unit":     strings.TrimSpace(f.Unit), "strategy": strings.TrimSpace(f.Strategy),
			"strategyKey": strings.TrimSpace(f.StrategyKey), "readOnly": f.ReadOnly != nil && *f.ReadOnly,
			"options": f.Options,
		}
		if strings.TrimSpace(f.ValueType) == "text" {
			value["valueType"], value["textValue"] = "text", strings.TrimSpace(f.TextValue)
		} else {
			if f.NumberValue == nil {
				f.NumberValue = new(float64)
			}
			value["valueType"], value["numberValue"] = "number", *f.NumberValue
		}
		result = append(result, value)
	}
	return result
}

// Only the Java registry's editable fields may be written. A concurrent worker
// owns runState, runHistory and the pending count.
func editableFields(current, src *document.NotificationRuleConfig, manageable bool) bson.M {
	var channels document.DeliveryChannels
	if src.Channels != nil {
		channels = *src.Channels
	}
	on := func(v *bool) bool { return v != nil && *v }
	channels.PushEnabled = new(on(channels.PushEnabled))
	channels.EmailEnabled = new(on(channels.EmailEnabled))
	channels.InAppEnabled = new(on(channels.InAppEnabled))
	channels.SupportChatEnabled = new(on(channels.SupportChatEnabled))
	var message document.MessageTemplate
	if src.Message != nil {
		message = *src.Message
	}
	message.PushTitle = strings.TrimSpace(message.PushTitle)
	message.PushBody = strings.TrimSpace(message.PushBody)
	message.EmailTemplateKey = strings.TrimSpace(message.EmailTemplateKey)
	message.EmailBody = strings.TrimSpace(message.EmailBody)
	message.EmailSubject = strings.TrimSpace(message.EmailSubject)
	message.CtaPath = util.FirstNonBlank(message.CtaPath, "/game")
	if src.AdminManageable != nil {
		manageable = *src.AdminManageable
	} else if current.AdminManageable != nil {
		manageable = *current.AdminManageable
	}
	timing := normalizedTiming(src.Timing, src.TriggerKind)
	fields := bson.M{
		"label": util.FirstNonBlank(src.Label, current.Label), "category": util.FirstNonBlank(src.Category, current.Category),
		"description": strings.TrimSpace(src.Description), "actionKey": util.FirstNonBlank(src.ActionKey, current.ActionKey),
		"triggerKind": util.FirstNonBlank(src.TriggerKind, current.TriggerKind), "enabled": on(src.Enabled),
		"manualRunEnabled": on(src.ManualRunEnabled), "adminManageable": manageable,
		"priority": int32(scheduleNumber(src.Priority, scheduleNumber(current.Priority, 1000))),
		"channels": channels, "timing": timing, "scheduleSlots": normalizedSlots(src, &timing), "message": message,
	}
	if len(src.Parameters) > 0 {
		fields["parameters"] = normalizedParameters(src.Parameters)
	}
	return fields
}
