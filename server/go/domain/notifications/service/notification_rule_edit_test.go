package service

import (
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

func TestRuleEdit(t *testing.T) {
	src := document.NotificationRuleConfig{
		BaseGroupID: new("other"), CreatedUser: "other", RunState: &document.RunState{},
		TriggerKind:   "scheduled_process",
		Timing:        &document.Timing{IntervalAmount: new(int32(2)), IntervalUnit: "weeks", Time: "14:35"},
		ScheduleSlots: []*document.ScheduleSlot{{Frequency: "bi-weekly", DayOfWeek: new(int32(4)), Time: "14:35"}},
	}
	fields := editableFields(&document.NotificationRuleConfig{Label: "existing"}, &src, true)
	for _, key := range []string{"baseGroupId", "createdUser", "runState", "runHistory", "parameters"} {
		if _, ok := fields[key]; ok {
			t.Fatalf("edit overwrites %s", key)
		}
	}
	timing := fields["timing"].(document.Timing)
	if timing.Mode != "interval" || *timing.IntervalSeconds != 1209600 || *timing.IntervalMinutes != 20160 || timing.CronExpression != "@every 2 weeks @ 14:35" {
		t.Fatalf("unexpected interval: %+v", timing)
	}
	slots := fields["scheduleSlots"].([]document.ScheduleSlot)
	if fields["label"] != "existing" || len(slots) != 1 || slots[0].CronExpression != "0 35 14 ? * 5" {
		t.Fatalf("unexpected edit: %v", fields)
	}
}
