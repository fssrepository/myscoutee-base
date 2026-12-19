package service

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestUpdateEvents(t *testing.T) {
	c := UpdateConfig{StateDir: filepath.Join(t.TempDir(), "state")}
	const id = "upd_fedcba9876543210fedcba9876543210"
	if _, err := c.UpdateStatus(id); !errors.Is(err, ErrUpdateMissing) {
		t.Fatal(err)
	}
	if _, err := os.Stat(c.StateDir); !os.IsNotExist(err) {
		t.Fatal("lookup created update state")
	}
	for name, phase := range map[string]string{"staging": "VERIFYING", "jobs": "RECOVERY_REQUIRED"} {
		dir := filepath.Join(c.StateDir, name, id)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		row := `{"schemaVersion":1,"jobId":"` + id + `","phase":"` + phase + `","requestedAt":"2026-07-28T19:31:00Z","updatedAt":"2026-07-28T19:32:00Z"}`
		if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(row), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "events.ndjson"), []byte(row+"\n{"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	overview, err := c.Overview(false)
	if err != nil || overview.Enabled || overview.LatestJob == nil || overview.LatestJob.Phase != "RECOVERY_REQUIRED" {
		t.Fatal("wrong durable status", err)
	}
	events, err := c.UpdateEvents(id, 1, 10)
	if err != nil || len(events.Items) != 1 || events.NextAfter != 2 || events.Items[0].Status.Phase != "RECOVERY_REQUIRED" || !events.Terminal {
		t.Fatal("incorrect resumed events", err)
	}
	demo, err := c.Overview(true)
	if err != nil || demo.LatestJob != nil {
		t.Fatal("demo exposed job", err)
	}
}
