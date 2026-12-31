package service

import (
	"math"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestSlotCalendarUsesLocalDateAndLatestOccurrence(t *testing.T) {
	for _, tc := range []struct{ name, freq, date, clock, zone, at, want string }{
		{"once", "one-time", "2026-02-01", "09:15", "UTC", "2026-01-03T11:00:00Z", "2026-02-01T09:15:00Z"},
		{"missing date", "one-time", "", "09:15", "", "2026-01-03T11:00:00Z", ""},
		{"bad zone", "weekly", "", "09:15", "Invalid/Zone", "2026-01-03T11:00:00Z", ""},
		{"bad clock", "daily", "", "25:00", "UTC", "2026-01-03T11:00:00Z", ""},
		{"before", "daily", "", "", "Europe/Budapest", "2026-01-03T07:59:59Z", "2026-01-02T08:00:00Z"},
		{"on time", "daily", "", "09:00", "Europe/Budapest", "2026-01-03T08:00:00Z", "2026-01-03T08:00:00Z"},
		{"alternating", "bi-weekly", "2026-01-05", "09:00", "", "2026-01-12T10:00:00Z", "2026-01-05T09:00:00Z"},
		{"anchor", "bi-weekly", "", "09:00", "", "2026-01-19T10:00:00Z", "2026-01-19T09:00:00Z"},
		{"last day", "monthly", "2026-01-31", "09:00", "", "2026-02-28T10:00:00Z", "2026-02-28T09:00:00Z"},
		{"month before", "monthly", "2026-01-31", "09:00", "", "2026-03-31T08:30:00Z", "2026-02-28T09:00:00Z"},
		{"leap", "yearly", "2024-02-29", "09:00", "", "2025-02-28T10:00:00Z", "2025-02-28T09:00:00Z"},
		{"past leap", "yearly", "2024-02-29", "09:00", "", "2025-02-28T08:00:00Z", "2024-02-29T09:00:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			slot := &document.ScheduleSlot{Frequency: tc.freq, Date: tc.date, Time: tc.clock, Timezone: tc.zone}
			at := *util.ParseExactInstant(tc.at)
			got := SlotOccurrence(slot, at)
			if tc.want == "" && !got.IsZero() || tc.want != "" && util.ISO(got) != tc.want {
				t.Fatal(got)
			}
			slot.Enabled = new(false)
			if !SlotOccurrence(slot, at).IsZero() {
				t.Fatal("disabled slot")
			}
		})
	}
}

func TestRuleModesAndScheduleExpressions(t *testing.T) {
	for _, tc := range []struct{ unit, cron string }{
		{"seconds", "0/2 * * * * ?"}, {"minutes", "0 0/2 * * * ?"}, {"hours", "0 5 0/2 * * ?"}, {"days", "0 5 13 1/2 * ?"}, {"months", "@every 2 months @ 13:05"},
	} {
		got := normalizedTiming(&document.Timing{Mode: " INTERVAL ", IntervalAmount: new(int32(2)), IntervalUnit: tc.unit, Time: "13:05"}, "timed")
		if got.Mode != "interval" || got.CronExpression != tc.cron {
			t.Fatal(tc, got)
		}
	}
	rule := &document.NotificationRuleConfig{ScheduleSlots: []*document.ScheduleSlot{
		nil, {Frequency: "unknown"}, {Frequency: "monthly", Date: "2026-03-14"}, {Frequency: "yearly", Date: "2024-02-29"},
		{Frequency: "one-time", Date: "2027-12-01"}, {Frequency: "one-time"}, {Frequency: "yearly"},
	}}
	slots := normalizedSlots(rule, &document.Timing{})
	for i, want := range []string{"0 0 9 * * ?", "0 0 9 * * ?", "0 0 9 14 * ?", "0 0 9 29 2 ?", "0 0 9 1 12 ?", "0 0 9 * * ?", "0 0 9 1 1 ?"} {
		if slots[i].CronExpression != want {
			t.Error(i, slots[i])
		}
	}
	now := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	for _, r := range []*document.NotificationRuleConfig{nil, {}, {Enabled: new(false)}, {Enabled: new(true)}, {Enabled: new(true), TriggerKind: "timed", Timing: &document.Timing{Mode: "manual"}}, {Enabled: new(true), TriggerKind: "timed", Timing: &document.Timing{Mode: "interval", Timezone: "Bad/Zone"}}} {
		if NextScheduledRunAtISO(r, now) != "" || IsScheduledRuleDue(r, now) {
			t.Error("unscheduled", r)
		}
	}
	rule.Enabled, rule.TriggerKind = new(true), "timed"
	if NextScheduledRunAtISO(rule, now) != "" || !IsScheduledRuleDue(rule, now) {
		t.Fatal("explicit slots")
	}
	rule.ScheduleSlots = nil
	rule.Timing = &document.Timing{Mode: "yearly", Month: new(int32(2)), DayOfMonth: new(int32(31))}
	if NextScheduledRunAtISO(rule, now) != "2026-02-28T09:00:00Z" || IsScheduledRuleDue(rule, now) || !IsScheduledRuleDue(rule, now.AddDate(0, 2, 0)) {
		t.Fatal("yearly")
	}
	rule.Timing = &document.Timing{Mode: "interval", Time: "11:00"}
	if IsScheduledRuleDue(rule, now) || !IsScheduledRuleDue(rule, now.Add(time.Hour)) {
		t.Fatal("first interval")
	}
}

func TestEditableFieldsRetainWorkerOwnership(t *testing.T) {
	current := &document.NotificationRuleConfig{AdminManageable: new(false)}
	src := &document.NotificationRuleConfig{Channels: &document.DeliveryChannels{InAppEnabled: new(true)}, Message: &document.MessageTemplate{PushTitle: " hello ", CtaPath: " /profile "},
		Parameters: []document.ParameterField{{Key: " "}, {Key: " title ", Group: "Work Hours", ValueType: "text", TextValue: " value "}, {Key: "amount", Group: "pushCount", ReadOnly: new(true)}},
	}
	fields := editableFields(current, src, true)
	if fields["adminManageable"] != false || fields["runState"] != nil {
		t.Fatal(fields)
	}
	if ch := fields["channels"].(document.DeliveryChannels); !*ch.InAppEnabled || *ch.PushEnabled {
		t.Fatal(ch)
	}
	if msg := fields["message"].(document.MessageTemplate); msg.PushTitle != "hello" || msg.CtaPath != "/profile" {
		t.Fatal(msg)
	}
	parameters := fields["parameters"].([]bson.M)
	if len(parameters) != 2 || parameters[0]["textValue"] != "value" || parameters[0]["labelKey"] != "admin.params.field.title" || parameters[0]["groupKey"] != "admin.params.group.work.hours" || parameters[1]["groupKey"] != "admin.params.group.push.count" || parameters[1]["numberValue"] != float64(0) || parameters[1]["readOnly"] != true {
		t.Fatal(parameters)
	}
	src.AdminManageable = new(true)
	if editableFields(current, src, false)["adminManageable"] != true {
		t.Fatal("explicit setting ignored")
	}
}

func TestLongIntervalDoesNotBecomeOneSecond(t *testing.T) {
	for _, tc := range []struct {
		timing  document.Timing
		minutes int32
	}{
		{document.Timing{IntervalAmount: new(int32(100)), IntervalUnit: "years"}, 52560000},
		{document.Timing{IntervalMinutes: new(int32(40000001))}, 40000001},
		{document.Timing{IntervalAmount: new(int32(math.MaxInt32)), IntervalUnit: "days"}, math.MaxInt32},
	} {
		got := normalizedTiming(&tc.timing, "scheduled_process")
		if *got.IntervalSeconds != math.MaxInt32 || *got.IntervalMinutes != tc.minutes {
			t.Error(*got.IntervalSeconds, *got.IntervalMinutes)
		}
	}
}

func TestLongMinuteIntervalRetainsSchedule(t *testing.T) {
	start := time.Date(2026, 1, 1, 11, 0, 45, 0, time.UTC)
	interval := &document.Timing{IntervalAmount: new(int32(math.MaxInt32)), IntervalUnit: "minutes"}
	got := nextInterval(interval, start, time.UTC)
	if got.Unix()-start.Truncate(time.Minute).Unix() != int64(math.MaxInt32)*60 {
		t.Fatal(got)
	}
}

func TestLegacyIntervalSecondsAndExplicitSlots(t *testing.T) {
	for _, tc := range []struct {
		seconds int32
		amount  int
		unit    string
	}{{0, 1, "seconds"}, {61, 61, "seconds"}, {120, 2, "minutes"}} {
		amount, unit, seconds := intervalSpec(&document.Timing{IntervalSeconds: &tc.seconds, IntervalMinutes: new(int32(10))})
		if amount != tc.amount || unit != tc.unit || seconds != max(1, int64(tc.seconds)) {
			t.Fatal(tc, amount, unit, seconds)
		}
	}
	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	slot := &document.ScheduleSlot{Frequency: "daily", Time: "09:00", Timezone: "UTC", Enabled: new(true)}
	rule := &document.NotificationRuleConfig{Enabled: new(true), TriggerKind: "timed", Timing: &document.Timing{Mode: "interval"}, ScheduleSlots: []*document.ScheduleSlot{slot}, RunState: &document.RunState{}}
	if NextScheduledRunAtISO(rule, now) != "" || !IsScheduledRuleDue(rule, now) {
		t.Fatal("explicit slot did not take precedence")
	}
	*slot.Enabled = false
	if IsScheduledRuleDue(rule, now) {
		t.Fatal("disabled slot still due")
	}
}

func TestNumericRuleOptionsSurviveNormalization(t *testing.T) {
	got := normalizedParameters([]document.ParameterField{{Key: "count", NumberValue: new(5.5), Options: []document.ParameterOption{{Value: "5.5"}}}})
	if got[0]["numberValue"] != 5.5 || got[0]["options"].([]document.ParameterOption)[0].Value != "5.5" {
		t.Fatal(got)
	}
}
