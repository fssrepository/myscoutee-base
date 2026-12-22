package service

import (
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
)

func TestAccountPurgeRespectsLeaseAndRetryDeadline(t *testing.T) {
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	const past, boundary, future = "2026-12-01T09:59:59Z", "2026-12-01T11:00:00+01:00", "2026-12-01T10:00:01Z"
	for _, tc := range []struct {
		name, status, lease, retry string
		due                        bool
	}{
		{"finished even after lease", "completed", past, past, false},
		{"already running", "running", future, past, false},
		{"expired lease", "running", boundary, future, true},
		{"waiting for retry", "failed", past, future, false},
		{"retry now", "failed", future, boundary, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			job := document.AccountPurgeJob{Status: tc.status, LockedUntilISO: tc.lease, NextRetryAtISO: tc.retry}
			if got := purgeDue(&job, now); got != tc.due {
				t.Fatalf("purgeDue = %t, want %t", got, tc.due)
			}
		})
	}
}
