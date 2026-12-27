package redis

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	driver "github.com/redis/go-redis/v9"
)

// Exercise go-redis command construction without a Redis daemon.
type streamReplies struct {
	commands [][]any
	streams  []driver.XStream
	err      error
}

func (s *streamReplies) DialHook(next driver.DialHook) driver.DialHook { return next }
func (s *streamReplies) ProcessPipelineHook(next driver.ProcessPipelineHook) driver.ProcessPipelineHook {
	return next
}
func (s *streamReplies) ProcessHook(driver.ProcessHook) driver.ProcessHook {
	return func(_ context.Context, cmd driver.Cmder) error {
		s.commands = append(s.commands, slices.Clone(cmd.Args()))
		if read, ok := cmd.(*driver.XStreamSliceCmd); ok {
			read.SetVal(s.streams)
		}
		cmd.SetErr(s.err)
		return s.err
	}
}
func streamClient(t *testing.T) (Client, *streamReplies) {
	t.Helper()
	client := New("127.0.0.1:0")
	replies := new(streamReplies)
	client.pool.AddHook(replies)
	t.Cleanup(func() {
		if err := client.Close(); err != nil {
			t.Error(err)
		}
	})
	return client, replies
}

func TestRetentionAndSessionCommands(t *testing.T) {
	c, replies := streamClient(t)
	ctx := t.Context()
	for _, err := range []error{
		c.TrimByAge(ctx, "  ", time.Hour), c.TrimByAge(ctx, "stream", 0),
		c.DeleteRecords(ctx, " ", []string{"1-0"}), c.DeleteRecords(ctx, "stream", []string{" ", ""}),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(replies.commands) != 0 {
		t.Fatal("empty operation issued a command")
	}
	earliest := time.Now().Add(-time.Hour).UnixMilli()
	if err := c.TrimByAge(ctx, "stream", time.Hour); err != nil {
		t.Fatal(err)
	}
	latest := time.Now().Add(-time.Hour).UnixMilli()
	trim := replies.commands[0]
	if len(trim) != 5 || strings.ToLower(fmt.Sprint(trim[:4])) != "[xtrim stream minid =]" {
		t.Fatal(trim)
	}
	stamp, ok := strings.CutSuffix(trim[4].(string), "-0")
	at, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil || !ok || at < earliest || at > latest {
		t.Fatal("wrong trim boundary", trim)
	}
	for _, err := range []error{
		c.DeleteRecords(ctx, "stream", []string{" 1-0 ", " ", "2-0"}),
		c.AppendPayload(ctx, "stream", "payload-value"),
		c.AppendSessionPayload(ctx, "session", "m1", true),
		c.AppendSessionPayload(ctx, "session", "m2", false),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	for i, want := range []string{"[xdel stream 1-0 2-0]", "[xadd stream * payload payload-value]", "[xadd session * payload m1 demo true]", "[xadd session * payload m2 demo false]"} {
		if got := fmt.Sprint(replies.commands[i+1]); got != want {
			t.Errorf("%s want %s", got, want)
		}
	}
	if !c.Ready(ctx) {
		t.Fatal("successful ping ignored")
	}
	replies.err = errors.New("offline")
	if c.Ready(ctx) || !errors.Is(c.AppendPayload(ctx, "stream", "new"), replies.err) {
		t.Fatal("redis failure ignored")
	}
}

func TestStreamReadsKeepOffsetsAndSkipUnverifiedSessionModes(t *testing.T) {
	c, replies := streamClient(t)
	ctx := t.Context()
	if out, err := c.ReadPayloads(ctx, nil, 1, time.Second); err != nil || out != nil || len(replies.commands) != 0 {
		t.Fatal(out, err)
	}
	offsets := map[string]string{"a": "1-0", "b": "3-0"}
	replies.streams = []driver.XStream{
		{Stream: "b"},
		{Stream: "a", Messages: []driver.XMessage{
			{ID: "2-0", Values: map[string]any{"payload": "first"}},
			{ID: "3-0", Values: map[string]any{"payload": 12}},
		}},
	}
	got, err := c.ReadPayloads(ctx, offsets, 0, time.Microsecond)
	if err != nil || len(got) != 1 || !slices.Equal(got["a"], []StreamRecord{{"2-0", "first"}, {"3-0", ""}}) {
		t.Fatal(got, err)
	}
	args := replies.commands[0]
	if len(args) != 8 || fmt.Sprint(args[:4]) != "[xread count 1 streams]" {
		t.Fatal(args)
	}
	for i := 4; i < 6; i++ {
		if args[i+2] != offsets[args[i].(string)] {
			t.Fatal("mismatched offsets", args)
		}
	}
	replies.streams = []driver.XStream{{Stream: "sessions", Messages: []driver.XMessage{
		{ID: "1-0", Values: map[string]any{"payload": "demo", "demo": "true"}},
		{ID: "2-0", Values: map[string]any{"payload": "real", "demo": "false"}},
		{ID: "3-0", Values: map[string]any{"payload": "", "demo": "true"}},
		{ID: "4-0", Values: map[string]any{"payload": 123}},
		{ID: "5-0", Values: map[string]any{"payload": "legacy"}},
		{ID: "6-0", Values: map[string]any{"payload": "invalid", "demo": "unknown"}},
	}}}
	var delivered []string
	last, err := c.ReadSessionPayloads(ctx, "sessions", "0-0", 2*time.Millisecond, func(payload string, demo bool) { delivered = append(delivered, fmt.Sprint(payload, "/", demo)) })
	if err != nil || last != "6-0" || !slices.Equal(delivered, []string{"demo/true", "real/false"}) {
		t.Fatal(last, delivered, err)
	}
	if cmd := fmt.Sprint(replies.commands[1]); cmd != "[xread count 100 block 2 streams sessions 0-0]" {
		t.Fatal(cmd)
	}
	offline := errors.New("offline")
	for _, failure := range []error{driver.Nil, offline} {
		replies.err = failure
		out, err := c.ReadPayloads(ctx, offsets, 2, time.Second)
		if out != nil || errors.Is(err, offline) != (failure == offline) || err == driver.Nil {
			t.Fatal(out, err)
		}
		after, err := c.ReadSessionPayloads(ctx, "sessions", last, 0, func(string, bool) { t.Error("redelivered on failure") })
		if after != last || errors.Is(err, offline) != (failure == offline) || err == driver.Nil {
			t.Fatal(after, err)
		}
	}
}
