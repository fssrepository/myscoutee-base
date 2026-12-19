package util

import "time"

// Dates are computed on a civil calendar. Resolve the local time only after
// choosing the date, matching ZonedDateTime's earlier offset and gap handling.
func ResolveLocalTime(wall time.Time, loc *time.Location, preferred *int) time.Time {
	_, before := wall.Add(-36 * time.Hour).In(loc).Zone()
	_, after := wall.Add(36 * time.Hour).In(loc).Zone()
	with := func(offset int) time.Time { return wall.Add(-time.Duration(offset) * time.Second).In(loc) }
	first := with(before)
	if before == after {
		return first
	}
	second := with(after)
	_, early := first.Zone()
	_, late := second.Zone()
	if late == after && (early != before || preferred != nil && *preferred == after) {
		return second
	}
	return first
}
