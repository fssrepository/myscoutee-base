package service

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/domain/administration/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/administration/config"
)

type telemetrySink struct {
	key, body string
	trimmed   time.Duration
	err       error
}

func (s *telemetrySink) AppendPayload(_ context.Context, key, data string) error {
	s.key, s.body = key, data
	return s.err
}
func (s *telemetrySink) TrimByAge(_ context.Context, key string, age time.Duration) error {
	if key != s.key {
		return errors.New("wrong key")
	}
	s.trimmed = age
	return nil
}
func TestTelemetryAppendAndRetention(t *testing.T) {
	ctx := t.Context()
	Record(ctx, redis.Client{}, false, nil, api.AdminTelemetryEvent{})
	s := config.DefaultStats()
	event := api.AdminTelemetryEvent{EventKey: " view ", Tags: map[string]string{" ": "missing", "empty": " ", " q ": " a "}}
	record(ctx, nil, config.Stats{}, false, nil, event)
	if err := appendEvent(ctx, nil, "stream", make(chan int)); err == nil {
		t.Fatal("invalid payload")
	}
	for _, amount := range []*int64{nil, new(int64(-1)), new(int64(3))} {
		event.Amount = amount
		sink := new(telemetrySink)
		record(ctx, sink, s, true, new("g"), event)
		var got api.AdminTelemetryEvent
		if err := json.Unmarshal([]byte(sink.body), &got); err != nil {
			t.Fatal(err)
		}
		want := int64(1)
		if amount != nil && *amount > 0 {
			want = *amount
		}
		if got.EventKey != "view" || *got.Amount != want || len(got.Tags) != 2 || got.Tags["q"] != "a" || got.Tags["baseGroupId"] != "g" || sink.trimmed != 30*24*time.Hour || sink.key != "admin:telemetry:DEMO:g" {
			t.Fatal(got, sink)
		}
	}
	failed := &telemetrySink{err: errors.New("offline")}
	record(ctx, failed, s, false, nil, event)
	if failed.key != s.StreamKey || failed.trimmed != 0 {
		t.Fatal(failed)
	}
}
