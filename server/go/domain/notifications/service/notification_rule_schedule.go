package service

import (
	"regexp"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

var clockPattern = regexp.MustCompile("^[0-9]{2}:[0-9]{2}$")

func scheduleClock(zone, clock string) (*time.Location, time.Time) {
	loc, err := time.LoadLocation(util.FirstNonBlank(zone, "UTC"))
	if err != nil {
		return nil, time.Time{}
	}
	clock = strings.TrimSpace(clock)
	if !clockPattern.MatchString(clock) {
		clock = "09:00"
	}
	t, err := time.Parse("15:04", clock)
	if err != nil {
		return nil, time.Time{}
	}
	return loc, t
}

func civilDay(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

func safeDate(year int, month time.Month, day int) time.Time {
	last := time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC)
	return time.Date(year, month, min(last.Day(), max(1, day)), 0, 0, 0, 0, time.UTC)
}

func shiftMonth(day time.Time, months int) time.Time {
	return safeDate(day.Year(), day.Month()+time.Month(months), day.Day())
}

func onWeekday(date time.Time, weekday int) time.Time {
	return date.AddDate(0, 0, weekday-1-(int(date.Weekday())+6)%7)
}

func scheduleNumber(n *int32, fallback int) int {
	if n == nil {
		return fallback
	}
	return int(*n)
}

func SlotOccurrence(slot *document.ScheduleSlot, now time.Time) time.Time {
	if slot.Enabled != nil && !*slot.Enabled {
		return time.Time{}
	}
	loc, clock := scheduleClock(slot.Timezone, slot.Time)
	if loc == nil {
		return time.Time{}
	}
	today := civilDay(now.In(loc))
	at := func(date time.Time) time.Time {
		return util.ResolveLocalTime(date.Add(time.Duration(clock.Hour()*60+clock.Minute())*time.Minute), loc, nil)
	}
	date, err := time.Parse(time.DateOnly, strings.TrimSpace(slot.Date))
	frequency := strings.ToLower(strings.TrimSpace(slot.Frequency))
	switch frequency {
	case "one-time":
		if err != nil {
			return time.Time{}
		}
		return at(date)
	case "weekly", "bi-weekly":
		weekday := min(7, max(1, scheduleNumber(slot.DayOfWeek, 1)))
		day := onWeekday(today, weekday)
		if at(day).After(now) {
			day = day.AddDate(0, 0, -7)
		}
		if frequency == "bi-weekly" {
			if err != nil {
				date = time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC)
			}
			if ((day.Unix()-onWeekday(date, weekday).Unix())/604800)%2 != 0 {
				day = day.AddDate(0, 0, -7)
			}
		}
		return at(day)
	case "monthly":
		occurrence := at(safeDate(today.Year(), today.Month(), date.Day()))
		if occurrence.After(now) {
			return at(safeDate(today.Year(), today.Month()-1, date.Day()))
		}
		return occurrence
	case "yearly":
		occurrence := at(safeDate(today.Year(), date.Month(), date.Day()))
		if occurrence.After(now) {
			return at(safeDate(today.Year()-1, date.Month(), date.Day()))
		}
		return occurrence
	default:
		if occurrence := at(today); !occurrence.After(now) {
			return occurrence
		}
		return at(today.AddDate(0, 0, -1))
	}
}

func intervalSpec(t *document.Timing) (int, string, int64) {
	units := []struct {
		name    string
		seconds int
	}{{"years", 31536000}, {"months", 2592000}, {"weeks", 604800}, {"days", 86400}, {"hours", 3600}, {"minutes", 60}, {"seconds", 1}}
	if amount := scheduleNumber(t.IntervalAmount, 0); amount > 0 {
		for _, unit := range units {
			if strings.TrimSpace(t.IntervalUnit) == unit.name {
				return amount, unit.name, int64(amount) * int64(unit.seconds)
			}
		}
	}
	seconds := int64(max(1, scheduleNumber(t.IntervalMinutes, 60))) * 60
	if t.IntervalSeconds != nil {
		seconds = int64(max(1, *t.IntervalSeconds))
	}
	// Seconds are the fallback when no larger unit divides the interval.
	for _, unit := range units[:len(units)-1] {
		if seconds%int64(unit.seconds) == 0 {
			return int(seconds / int64(unit.seconds)), unit.name, seconds
		}
	}
	return int(seconds), "seconds", seconds
}

func nextInterval(t *document.Timing, last time.Time, loc *time.Location) time.Time {
	amount, unit, _ := intervalSpec(t)
	local := last.In(loc)
	day := civilDay(local)
	switch unit {
	case "minutes":
		return time.Unix(local.Truncate(time.Minute).Unix()+int64(amount)*60, 0).In(loc)
	case "seconds":
		return local.Add(time.Duration(amount) * time.Second)
	case "hours":
		return time.Unix(local.Unix()+int64(amount)*3600, int64(local.Nanosecond()))
	case "days":
		day = day.AddDate(0, 0, amount)
	case "weeks":
		day = day.AddDate(0, 0, 7*amount)
	case "months":
		day = shiftMonth(day, amount)
	case "years":
		day = shiftMonth(day, 12*amount)
	}
	_, offset := local.Zone()
	wall := time.Date(day.Year(), day.Month(), day.Day(), local.Hour(), local.Minute(), local.Second(), local.Nanosecond(), time.UTC)
	return util.ResolveLocalTime(wall, loc, &offset)
}

func lastRun(rule *document.NotificationRuleConfig) string {
	if rule.RunState == nil {
		return ""
	}
	return strings.TrimSpace(rule.RunState.LastRunAtISO)
}

func scheduleSlots(rule *document.NotificationRuleConfig, t *document.Timing) []*document.ScheduleSlot {
	slots := make([]*document.ScheduleSlot, 0, len(rule.ScheduleSlots))
	for _, s := range rule.ScheduleSlots {
		if s != nil {
			slots = append(slots, s)
		}
	}
	switch strings.ToLower(strings.TrimSpace(t.Mode)) {
	case "manual", "interval", "yearly":
	default:
		if len(slots) == 0 {
			slots = append(slots, &document.ScheduleSlot{Frequency: "daily", Time: t.Time, Timezone: t.Timezone})
		}
	}
	return slots
}

func nextRun(t *document.Timing, last *time.Time, now time.Time) time.Time {
	loc, clock := scheduleClock(t.Timezone, t.Time)
	if loc == nil {
		return time.Time{}
	}
	switch strings.ToLower(strings.TrimSpace(t.Mode)) {
	case "interval":
		if last == nil {
			return now
		}
		return nextInterval(t, *last, loc)
	case "yearly":
		day := safeDate(now.In(loc).Year(), time.Month(min(12, max(1, scheduleNumber(t.Month, 1)))), scheduleNumber(t.DayOfMonth, 1))
		return util.ResolveLocalTime(day.Add(time.Duration(clock.Hour()*60+clock.Minute())*time.Minute), loc, nil)
	}
	return time.Time{}
}

func NextScheduledRunAtISO(rule *document.NotificationRuleConfig, now time.Time) string {
	if rule == nil || rule.Enabled == nil || !*rule.Enabled || rule.Timing == nil || len(scheduleSlots(rule, rule.Timing)) > 0 {
		return ""
	}
	if next := nextRun(rule.Timing, util.ParseExactInstant(lastRun(rule)), now); !next.IsZero() {
		return util.ISO(next)
	}
	return ""
}

func IsScheduledRuleDue(rule *document.NotificationRuleConfig, now time.Time) bool {
	if rule == nil || rule.Enabled == nil || !*rule.Enabled {
		return false
	}
	trigger := strings.TrimSpace(rule.TriggerKind)
	if trigger != "timed" && trigger != "scheduled_process" {
		return false
	}
	last := util.ParseExactInstant(lastRun(rule))
	due := func(occ time.Time) bool { return !occ.IsZero() && !occ.After(now) && (last == nil || last.Before(occ)) }
	t := rule.Timing
	if t == nil {
		t = &document.Timing{}
	}
	slots := scheduleSlots(rule, t)
	if len(slots) > 0 {
		// An imported schedule may opt out of occurrences before installation.
		var start *time.Time
		if rule.RunState != nil && rule.RunState.ScheduleStartsAtISO != nil {
			start = util.ParseExactInstant(*rule.RunState.ScheduleStartsAtISO)
			if start == nil {
				return false
			}
		}
		for _, slot := range slots {
			occurrence := SlotOccurrence(slot, now)
			if due(occurrence) && (start == nil || !occurrence.Before(*start)) {
				return true
			}
		}
		return false
	}
	next := nextRun(t, last, now)
	if strings.EqualFold(strings.TrimSpace(t.Mode), "interval") {
		loc, clock := scheduleClock(t.Timezone, t.Time)
		if loc == nil {
			return false
		}
		local := now.In(loc)
		return local.Hour()*60+local.Minute() >= clock.Hour()*60+clock.Minute() && !next.IsZero() && !next.After(now)
	}
	return due(next)
}
