package service

import (
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

func TestScheduledRunBoundary(t *testing.T) {
	for _, tc := range []struct{ zone, unit, last, next string }{
		{"UTC", "seconds", "2026-01-01T23:59:59Z", "2026-01-02T00:00:00Z"},
		{"UTC", "hours", "2026-01-01T23:05:07Z", "2026-01-02T00:05:07Z"},
		{"UTC", "weeks", "2026-01-31T08:05:00Z", "2026-02-07T08:05:00Z"},
		{"UTC", "years", "2024-02-29T08:05:00Z", "2025-02-28T08:05:00Z"},
		{"UTC", "minutes", "2026-09-02T06:49:51.458Z", "2026-09-02T06:50:00Z"},
		{"Europe/Budapest", "days", "2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z"},
		{"UTC", "months", "2026-01-31T02:00:00Z", "2026-02-28T02:00:00Z"},
	} {
		rule := &document.NotificationRuleConfig{Enabled: new(true), TriggerKind: "timed",
			Timing:   &document.Timing{Mode: "interval", Time: "00:00", Timezone: tc.zone, IntervalAmount: new(int32(1)), IntervalUnit: tc.unit},
			RunState: &document.RunState{LastRunAtISO: tc.last}}
		next := *util.ParseExactInstant(tc.next)
		if got := NextScheduledRunAtISO(rule, next); got != tc.next || IsScheduledRuleDue(rule, next.Add(-time.Nanosecond)) || !IsScheduledRuleDue(rule, next) {
			t.Errorf("%s: expected boundary %s, got %s", tc.unit, tc.next, got)
		}
	}
}

func TestWeeklyScheduleActivation(t *testing.T) {
	slot := &document.ScheduleSlot{Frequency: "weekly", DayOfWeek: new(int32(3)), Time: "03:00", Timezone: "UTC"}
	rule := &document.NotificationRuleConfig{Enabled: new(true), TriggerKind: "scheduled_process", ScheduleSlots: []*document.ScheduleSlot{slot}, RunState: &document.RunState{ScheduleStartsAtISO: new("")}}
	wednesday := time.Date(2026, 12, 30, 3, 0, 0, 0, time.UTC)
	if IsScheduledRuleDue(rule, wednesday) {
		t.Fatal("import not finished")
	}
	rule.RunState.ScheduleStartsAtISO = new(util.ISO(wednesday.Add(-24 * time.Hour)))
	if IsScheduledRuleDue(rule, wednesday.Add(-time.Second)) || !IsScheduledRuleDue(rule, wednesday) {
		t.Fatal("unexpected first slot")
	}
	rule.RunState.LastRunAtISO = util.ISO(wednesday.Add(time.Second))
	if IsScheduledRuleDue(rule, wednesday.Add(time.Hour)) || !IsScheduledRuleDue(rule, wednesday.AddDate(0, 0, 7)) {
		t.Fatal("unexpected repeat")
	}
	rule.RunState.ScheduleStartsAtISO = new(util.ISO(wednesday.AddDate(0, 0, 8)))
	if IsScheduledRuleDue(rule, wednesday.AddDate(0, 0, 9)) {
		t.Fatal("backdated after reactivation")
	}
}
