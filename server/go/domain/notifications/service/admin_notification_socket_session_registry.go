package service

import (
	"encoding/json"
	"strings"
	"sync"

	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

// Each registry belongs to one database. Group selection is fixed for the connection.
type AdminNotificationSessions struct {
	mu        sync.Mutex
	listeners map[chan []byte]*string
}

func (s *AdminNotificationSessions) Subscribe(group *string) (<-chan []byte, func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listeners == nil {
		s.listeners = map[chan []byte]*string{}
	}
	stream := make(chan []byte, 32)
	s.listeners[stream] = group
	return stream, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.listeners, stream)
	}
}

func (s *AdminNotificationSessions) Broadcast(rule *document.NotificationRuleConfig) {
	if rule == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.listeners) == 0 {
		return
	}
	state := rule.RunState
	if state == nil {
		state = &document.RunState{}
	}
	history := rule.RunHistory
	if history == nil {
		history = []document.RunHistoryEntry{}
	}
	s.publishLocked(rule.BaseGroupID, map[string]any{"type": "rule-runtime", "ruleKey": strings.TrimSpace(rule.RuleKey), "runState": state, "runHistory": history, "updatedDate": strings.TrimSpace(rule.UpdatedDate), "updatedUser": strings.TrimSpace(rule.UpdatedUser)})
}

func (s *AdminNotificationSessions) publishLocked(target *string, event map[string]any) {
	data, err := json.Marshal(event)
	if err != nil {
		return
	}
	for stream, group := range s.listeners {
		if !sameGroup(group, target) {
			continue
		}
		select {
		case stream <- data:
		default:
			delete(s.listeners, stream)
			close(stream)
		}
	}
}
