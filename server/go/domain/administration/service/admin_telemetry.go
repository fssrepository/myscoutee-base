package service

import (
	"context"
	"encoding/json"
	"log"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/administration/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/administration/config"
)

type telemetryStream interface {
	AppendPayload(context.Context, string, string) error
	TrimByAge(context.Context, string, time.Duration) error
}

func Record(ctx context.Context, client redis.Client, demo bool, group *string, event api.AdminTelemetryEvent) {
	record(ctx, client, config.TelemetrySettings(), demo, group, event)
}

func record(ctx context.Context, client telemetryStream, s config.Stats, demo bool, group *string, event api.AdminTelemetryEvent) {
	event.EventKey = strings.TrimSpace(event.EventKey)
	if !s.Enabled || event.EventKey == "" {
		return
	}
	scope := "global"
	if group != nil {
		scope = *group
	}
	key := s.Key(demo, group)
	event.Domain = strings.TrimSpace(event.Domain)
	event.EntityID = strings.TrimSpace(event.EntityID)
	event.ActorUserID = strings.TrimSpace(event.ActorUserID)
	tags := map[string]string{}
	for k, v := range event.Tags {
		if k, v := strings.TrimSpace(k), strings.TrimSpace(v); k != "" && v != "" {
			tags[k] = v
		}
	}
	tags["baseGroupId"] = scope
	event.Tags = tags
	if event.Amount == nil || *event.Amount < 1 {
		one := int64(1)
		event.Amount = &one
	}
	event.OccurredAtISO = util.ISO(time.Now())
	err := appendEvent(ctx, client, key, event)
	if err == nil {
		err = client.TrimByAge(ctx, key, time.Duration(s.StreamRetentionDays)*24*time.Hour)
	}
	if err != nil {
		log.Print("Unable to enqueue admin telemetry event")
	}
}

func appendEvent(ctx context.Context, client telemetryStream, key string, event any) error {
	data, err := json.Marshal(event)
	if err != nil {
		return err
	}
	return client.AppendPayload(ctx, key, string(data))
}
