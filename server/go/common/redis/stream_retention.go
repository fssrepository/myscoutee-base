package redis

import (
	"context"
	"strconv"
	"strings"
	"time"

	driver "github.com/redis/go-redis/v9"
)

type Client struct{ pool *driver.Client }

func New(addr string) Client {
	return Client{pool: driver.NewClient(&driver.Options{Addr: addr, Protocol: 2, ContextTimeoutEnabled: true, DisableIdentity: true, MaxRetries: -1})}
}

func (c Client) Close() error                   { return c.pool.Close() }
func (c Client) Ready(ctx context.Context) bool { return c.pool.Ping(ctx).Err() == nil }

func (c Client) TrimByAge(ctx context.Context, key string, retention time.Duration) error {
	if strings.TrimSpace(key) == "" || retention <= 0 {
		return nil
	}
	return c.pool.XTrimMinID(ctx, key, strconv.FormatInt(time.Now().Add(-retention).UnixMilli(), 10)+"-0").Err()
}

func (c Client) DeleteRecords(ctx context.Context, key string, ids []string) error {
	if strings.TrimSpace(key) == "" {
		return nil
	}
	var values []string
	for _, id := range ids {
		if v := strings.TrimSpace(id); v != "" {
			values = append(values, v)
		}
	}
	if len(values) == 0 {
		return nil
	}
	return c.pool.XDel(ctx, key, values...).Err()
}

func (c Client) AppendPayload(ctx context.Context, key, payload string) error {
	return c.pool.XAdd(ctx, &driver.XAddArgs{Stream: key, Values: []any{"payload", payload}}).Err()
}

func (c Client) AppendSessionPayload(ctx context.Context, key, payload string, demo bool) error {
	return c.pool.XAdd(ctx, &driver.XAddArgs{Stream: key, Values: []any{"payload", payload, "demo", strconv.FormatBool(demo)}}).Err()
}

type StreamRecord struct{ ID, Payload string }

// ReadPayloads blocks on all eligible streams together. Return the ID even for a malformed payload.
func (c Client) ReadPayloads(ctx context.Context, offsets map[string]string, count int, block time.Duration) (map[string][]StreamRecord, error) {
	if len(offsets) == 0 {
		return nil, nil
	}
	keys := make([]string, 0, 2*len(offsets))
	for key := range offsets {
		keys = append(keys, key)
	}
	for _, key := range keys {
		keys = append(keys, offsets[key])
	}
	if block < time.Millisecond {
		block = -1
	}
	streams, err := c.pool.XRead(ctx, &driver.XReadArgs{Streams: keys, Count: int64(max(1, count)), Block: block}).Result()
	if err == driver.Nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out := make(map[string][]StreamRecord, len(streams))
	for _, stream := range streams {
		records := make([]StreamRecord, 0, len(stream.Messages))
		for _, m := range stream.Messages {
			raw, _ := m.Values["payload"].(string)
			records = append(records, StreamRecord{m.ID, raw})
		}
		if len(records) > 0 {
			out[stream.Stream] = records
		}
	}
	return out, nil
}

func (c Client) ReadSessionPayloads(ctx context.Context, key, last string, block time.Duration, receive func(string, bool)) (string, error) {
	if block <= 0 {
		block = -1
	}
	streams, err := c.pool.XRead(ctx, &driver.XReadArgs{Streams: []string{key, last}, Count: 100, Block: block}).Result()
	if err == driver.Nil {
		return last, nil
	}
	if err != nil {
		return last, err
	}
	for _, stream := range streams {
		for _, message := range stream.Messages {
			last = message.ID
			if raw, ok := message.Values["payload"].(string); ok && raw != "" {
				// Do not replay older records that lack a verified source mode.
				mode, _ := message.Values["demo"].(string)
				if mode == "true" || mode == "false" {
					receive(raw, mode == "true")
				}
			}
		}
	}
	return last, nil
}
