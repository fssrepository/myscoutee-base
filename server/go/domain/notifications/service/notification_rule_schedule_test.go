package service

import (
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

func TestScheduledRunBoundary(t *testing.T) {
	for _, tc := range []struct{ zone, unit, last, next string }{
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
