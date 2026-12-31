package config

import "testing"

func TestStatsEnvironment(t *testing.T) {
	for _, key := range []string{"ENABLED", "STREAM_RETENTION_DAYS", "MAX_BATCH_SIZE", "STREAM_KEY"} {
		t.Setenv("ADMIN_STATS_"+key, "")
	}
	if got := loadStats(); got != DefaultStats() {
		t.Fatal(got)
	}
	t.Setenv("ADMIN_STATS_ENABLED", "false")
	t.Setenv("ADMIN_STATS_STREAM_RETENTION_DAYS", "0")
	t.Setenv("ADMIN_STATS_MAX_BATCH_SIZE", "42")
	t.Setenv("ADMIN_STATS_STREAM_KEY", " stream ")
	if got := loadStats(); got != (Stats{false, "stream", 42, 1}) || got.Key(true, nil) != "stream:DEMO:default" || got.Key(false, new("g")) != "stream:REAL:g" || got.Key(false, nil) != "stream" {
		t.Fatal(got)
	}
}
