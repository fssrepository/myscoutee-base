package config

import (
	"os"
	"strconv"
	"strings"
	"sync"
)

type Stats struct {
	Enabled                           bool
	StreamKey                         string
	MaxBatchSize, StreamRetentionDays int
}

var TelemetrySettings = sync.OnceValue(loadStats)

func loadStats() Stats {
	s := DefaultStats()
	if v, err := strconv.ParseBool(os.Getenv("ADMIN_STATS_ENABLED")); err == nil {
		s.Enabled = v
	}
	if n, err := strconv.Atoi(os.Getenv("ADMIN_STATS_STREAM_RETENTION_DAYS")); err == nil {
		s.StreamRetentionDays = n
	}
	if n, err := strconv.Atoi(os.Getenv("ADMIN_STATS_MAX_BATCH_SIZE")); err == nil {
		s.MaxBatchSize = n
	}
	s.StreamKey = os.Getenv("ADMIN_STATS_STREAM_KEY")
	return s.Normalize()
}

func (s Stats) Key(demo bool, group *string) string {
	if !demo && group == nil {
		return s.StreamKey
	}
	mode, id := "REAL", "default"
	if demo {
		mode = "DEMO"
	}
	if group != nil {
		id = *group
	}
	return s.StreamKey + ":" + mode + ":" + id
}

func DefaultStats() Stats { return Stats{true, "admin:telemetry", 500, 30} }
func (s Stats) Normalize() Stats {
	s.StreamKey = strings.TrimSpace(s.StreamKey)
	if s.StreamKey == "" {
		s.StreamKey = DefaultStats().StreamKey
	}
	s.MaxBatchSize = max(s.MaxBatchSize, 1)
	s.StreamRetentionDays = max(s.StreamRetentionDays, 1)
	return s
}
