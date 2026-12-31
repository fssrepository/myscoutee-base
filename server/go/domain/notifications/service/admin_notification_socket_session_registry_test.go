package service

import (
	"encoding/json"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

func TestAdminRuntimeUpdatesStayWithinSubscribedGroup(t *testing.T) {
	var sessions AdminNotificationSessions
	global, stopGlobal := sessions.Subscribe(nil)
	defer stopGlobal()
	group, stopGroup := sessions.Subscribe(new("g"))
	defer stopGroup()
	sessions.Broadcast(nil)
	sessions.Broadcast(&document.NotificationRuleConfig{RuleKey: " digest ", UpdatedUser: " admin ", UpdatedDate: " now "})
	if len(global) != 1 || len(group) != 0 {
		t.Fatal("global update crossed workspace boundary")
	}
	var event struct {
		Type, RuleKey, UpdatedUser, UpdatedDate string
		RunState                                *document.RunState
		RunHistory                              []document.RunHistoryEntry
	}
	if err := json.Unmarshal(<-global, &event); err != nil || event.Type != "rule-runtime" || event.RuleKey != "digest" || event.UpdatedUser != "admin" || event.UpdatedDate != "now" || event.RunState == nil || event.RunHistory == nil || len(event.RunHistory) != 0 {
		t.Fatal(event, err)
	}
	rule := &document.NotificationRuleConfig{BaseGroupID: new("g"), RuleKey: "local", RunState: &document.RunState{CurrentStatus: "done"}, RunHistory: []document.RunHistoryEntry{{ID: "run"}}}
	sessions.Broadcast(rule)
	if len(global) != 0 || len(group) != 1 {
		t.Fatal("group update crossed workspace boundary")
	}
	if err := json.Unmarshal(<-group, &event); err != nil || event.RuleKey != "local" || event.RunState.CurrentStatus != "done" || len(event.RunHistory) != 1 || event.RunHistory[0].ID != "run" {
		t.Fatal(event, err)
	}
	stopGroup()
	sessions.Broadcast(rule)
	if len(group) != 0 {
		t.Fatal("delivery after unsubscribe")
	}
}

func TestAdminRuntimeDisconnectsOnlyTheSlowSubscriber(t *testing.T) {
	var sessions AdminNotificationSessions
	slow, stop := sessions.Subscribe(nil)
	defer stop()
	fast, done := sessions.Subscribe(nil)
	defer done()
	for n := 0; n <= cap(slow); n++ {
		sessions.Broadcast(&document.NotificationRuleConfig{RuleKey: "digest"})
		select {
		case _, ok := <-fast:
			if !ok {
				t.Fatal("active listener closed")
			}
		default:
			t.Fatal("slow listener blocked delivery")
		}
	}
	for range cap(slow) {
		if _, ok := <-slow; !ok {
			t.Fatal("lost queued update")
		}
	}
	select {
	case _, ok := <-slow:
		if ok {
			t.Fatal("slow stream received extra data")
		}
	default:
		t.Fatal("full stream still open")
	}
}

func TestInvalidRuntimeEventDoesNotDisconnectListener(t *testing.T) {
	var s AdminNotificationSessions
	stream, stop := s.Subscribe(nil)
	defer stop()
	s.mu.Lock()
	s.publishLocked(nil, map[string]any{"invalid": make(chan bool)})
	s.mu.Unlock()
	if len(stream) != 0 {
		t.Fatal("published unencodable event")
	}
	s.Broadcast(&document.NotificationRuleConfig{RuleKey: "valid"})
	if len(stream) != 1 {
		t.Fatal("listener disconnected")
	}
}
