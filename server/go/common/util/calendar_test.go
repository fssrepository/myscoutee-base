package util

import (
	"testing"
	"time"
	_ "time/tzdata"
)

func TestCivilTimeResolvesSpringGapAndAutumnOverlap(t *testing.T) {
	loc, err := time.LoadLocation("Europe/Bratislava")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, wall string
		offset     *int
		want       string
	}{
		{"winter", "2026-01-05T12:15:00Z", nil, "2026-01-05T12:15:00+01:00"},
		{"summer", "2026-07-05T12:15:00Z", nil, "2026-07-05T12:15:00+02:00"},
		{"spring gap", "2026-03-29T02:30:00Z", nil, "2026-03-29T03:30:00+02:00"},
		{"after gap", "2026-03-29T04:30:00Z", nil, "2026-03-29T04:30:00+02:00"},
		{"first occurrence", "2026-10-25T02:30:00Z", nil, "2026-10-25T02:30:00+02:00"},
		{"preferred early offset", "2026-10-25T02:30:00Z", new(7200), "2026-10-25T02:30:00+02:00"},
		{"second occurrence", "2026-10-25T02:30:00Z", new(3600), "2026-10-25T02:30:00+01:00"},
		{"after overlap", "2026-10-25T05:30:00Z", nil, "2026-10-25T05:30:00+01:00"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wall, err := time.Parse(time.RFC3339, tc.wall)
			if err != nil {
				t.Fatal(err)
			}
			if got := ResolveLocalTime(wall, loc, tc.offset).Format(time.RFC3339); got != tc.want {
				t.Fatalf("got %s, want %s", got, tc.want)
			}
		})
	}
}

func TestPersistedInstantRoundTripAndDateOrdering(t *testing.T) {
	for in, want := range map[string]string{
		"2026-01-01T00:01:00+01:00":      "2025-12-31T23:01:00Z",
		"2026-01-01T00:01:00.1Z":         "2026-01-01T00:01:00.100Z",
		"2026-01-01T00:01:00.00001Z":     "2026-01-01T00:01:00.000010Z",
		"2026-01-01T00:01:00.000000001Z": "2026-01-01T00:01:00.000000001Z",
	} {
		parsed := ParseInstant(" " + in + " ")
		if parsed == nil || parsed.Location() != time.UTC || ISO(*parsed) != want || SortableDate(in) != parsed.UnixMilli() {
			t.Fatalf("%s => %v", in, parsed)
		}
		if ParseExactInstant(" "+in) != nil {
			t.Error("accepted leading whitespace")
		}
	}
	if SortableDate("2026-04-04") >= SortableDate("2026-04-04T00:01") || SortableDate("2026-04-04T00:01") >= SortableDate("2026-04-04T00:01:01") || SortableDate("bad") != 0 {
		t.Fatal("date ordering")
	}
	early, late := ParseInstant("2026-04-04T13:00:00Z"), ParseInstant("2026-04-04T14:00:00Z")
	if MaxInstant(early, late) != late || MaxInstant(late, early) != late || MaxInstant(nil, late) != late || MaxInstant(early, nil) != early || MaxInstant(nil, nil) != nil {
		t.Fatal("unexpected maximum")
	}
}
