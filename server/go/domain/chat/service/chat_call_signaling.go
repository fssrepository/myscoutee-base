package service

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
)

type callRequest struct {
	Action, CallID, TargetSessionID, Bundle, NodeID, ClientID string
	Video                                                     bool
	Data                                                      *string
	Muted                                                     *bool
	Epoch                                                     *int64
}

type participant struct {
	SessionID string `json:"sessionId"`
	UserID    string `json:"userId"`
	Bundle    string `json:"bundle"`
	ClientID  string `json:"clientId"`
	Video     bool   `json:"video"`
	Moderator bool   `json:"moderator"`
	Muted     bool   `json:"mutedByAdmin"`
}

type callRoom struct {
	id, node     string
	video        bool
	epoch        int64
	participants []participant
	muted        map[string]bool
}

var callID = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
var bundle = regexp.MustCompile("^[A-Za-z0-9+/]+={0,2}$")
var stunURL = regexp.MustCompile(`^stuns?:[A-Za-z0-9.\[\]:-]+$`)

func callNodes(host string) []bson.M {
	var nodes []bson.M
	for _, s := range strings.Split(os.Getenv("CHAT_CALL_STUN_URLS"), ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if !stunURL.MatchString(s) {
			return nil
		}
		nodes = append(nodes, bson.M{"id": "owned-" + strconv.Itoa(len(nodes)), "label": s, "urls": []string{s}})
	}
	if len(nodes) != 0 {
		return nodes
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if host == "" {
		return nil
	}
	endpoint := "stun:" + net.JoinHostPort(host, cmp.Or(os.Getenv("CHAT_CALL_STUN_PORT"), "3478"))
	if !stunURL.MatchString(endpoint) {
		return nil
	}
	return []bson.M{{"id": "owned-0", "label": "MyScoutee", "urls": []string{endpoint}}}
}

type stunDialer func(context.Context, string, string) (net.Conn, error)

func stunAvailable(ctx context.Context, dial stunDialer) bool {
	timeout, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
	defer cancel()
	target := net.JoinHostPort(cmp.Or(os.Getenv("CHAT_CALL_STUN_HEALTH_HOST"), "stun"), "3478")
	conn, err := dial(timeout, "udp", target)
	if err != nil {
		return false
	}
	defer conn.Close()
	deadline, _ := timeout.Deadline()
	conn.SetDeadline(deadline)
	request := [20]byte{0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42}
	rand.Read(request[8:])
	if _, err := conn.Write(request[:]); err != nil {
		return false
	}
	var response [2048]byte
	n, err := conn.Read(response[:])
	return err == nil && n >= 20 && binary.BigEndian.Uint16(response[:2]) == 0x101 && int(binary.BigEndian.Uint16(response[2:4])) <= n-20 && bytes.Equal(response[4:20], request[4:])
}

func (r *SessionRegistry) probeCalls(ctx context.Context, dial stunDialer) {
	for ctx.Err() == nil {
		available := stunAvailable(ctx, dial)
		r.mu.Lock()
		if r.available != available {
			r.available = available
			for room, refs := range r.rooms {
				for _, s := range refs {
					s.Send(bson.M{"type": "call", "kind": "availability", "chatId": room.id, "available": available})
				}
			}
		}
		r.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Second):
		}
	}
}

func (room *callRoom) has(session string) int {
	return slices.IndexFunc(room.participants, func(p participant) bool { return p.SessionID == session })
}

func (room *callRoom) message(s *Session, kind, sender string, data *string) {
	msg := bson.M{"type": "call", "chatId": s.room.id, "kind": kind, "callId": room.id, "senderSessionId": mapper.Nullable(sender), "selfSessionId": nil, "participants": nil, "data": data, "video": room.video, "nodeId": room.node, "error": nil, "epoch": room.epoch}
	if kind == "roster" {
		msg["selfSessionId"], msg["participants"] = s.ID, room.participants
	}
	s.Send(msg)
}

func (room *callRoom) roster(sessions map[string]*Session) {
	for i, p := range room.participants {
		room.participants[i].Muted = room.muted[p.UserID]
	}
	for _, p := range room.participants {
		if ref := sessions[p.SessionID]; ref != nil {
			room.message(ref, "roster", "", nil)
		}
	}
}

// A call's membership, coordinator and epoch change under the session registry lock.
func (r *SessionRegistry) leave(s *Session) {
	room := r.calls[s.room]
	if room == nil {
		return
	}
	i := room.has(s.ID)
	if i < 0 {
		return
	}
	room.participants = slices.Delete(room.participants, i, i+1)
	refs := r.rooms[s.room]
	if len(room.participants) == 0 {
		delete(r.calls, s.room)
		for _, ref := range refs {
			room.message(ref, "ended", "", nil)
		}
	} else {
		room.roster(refs)
	}
}

func (c Chats) call(ctx context.Context, s *Session, raw json.RawMessage) bool {
	minute := time.Now().Unix() / 60
	if minute != s.callMinute {
		s.callMinute = minute
		s.calls = 0
	}
	s.calls++
	var req callRequest
	if s.calls > 512 || json.Unmarshal(raw, &req) != nil {
		return false
	}
	snap, status := c.Require(ctx, s.room.id)
	if status != 200 {
		return false
	}
	moderator := IsAdmin(snap.Actor)
	if !moderator && c.Moderate != nil && (req.Action == "join" || req.Action == "mute") {
		ok, err := c.Moderate(ctx, c.DB, snap.Viewer, snap.Actor)
		if err != nil {
			return false
		}
		moderator = ok
	}
	r := c.Sessions
	r.mu.Lock()
	defer r.mu.Unlock()
	refs, room := r.rooms[s.room], r.calls[s.room]
	if refs[s.ID] == nil {
		return false
	}
	if req.Action == "configuration" {
		nodes := callNodes(s.Host)
		if len(nodes) == 0 {
			return false
		}
		s.Send(bson.M{"type": "call", "chatId": s.room.id, "kind": "configuration", "nodes": nodes, "available": r.available})
		if room != nil {
			room.message(s, "invite", "", nil)
		}
		return true
	}
	if !callID.MatchString(req.CallID) || (room != nil && req.CallID != room.id) {
		return false
	}
	if req.Action == "join" {
		if !r.available || len(req.Bundle) > 8192 || !bundle.MatchString(req.Bundle) || !callID.MatchString(req.ClientID) || !slices.ContainsFunc(callNodes(s.Host), func(n bson.M) bool { return n["id"] == req.NodeID }) {
			return false
		}
		created := room == nil
		if created {
			room = &callRoom{id: req.CallID, node: req.NodeID, video: req.Video, muted: map[string]bool{}}
		}
		if room.node != req.NodeID {
			return false
		}
		p := participant{s.ID, s.User, req.Bundle, req.ClientID, req.Video, moderator, room.muted[s.User]}
		idx := room.has(s.ID)
		if idx < 0 && len(room.participants) >= 16 || idx >= 0 && room.participants[idx] != p {
			return false
		}
		for _, old := range room.participants {
			if old.ClientID == p.ClientID && old.SessionID != p.SessionID {
				return false
			}
		}
		if idx < 0 {
			room.participants = append(room.participants, p)
		}
		r.calls[s.room] = room
		room.roster(refs)
		if created {
			for _, ref := range refs {
				if ref.ID != s.ID {
					room.message(ref, "invite", s.ID, nil)
				}
			}
		}
		return true
	}
	if room == nil {
		return false
	}
	if req.Action == "decline" {
		for _, ref := range refs {
			if room.has(ref.ID) >= 0 {
				room.message(ref, "declined", s.ID, nil)
			}
		}
		return true
	}
	idx := room.has(s.ID)
	if idx < 0 {
		return false
	}
	target := room.has(req.TargetSessionID)
	switch req.Action {
	case "leave":
		r.leave(s)
		return true
	case "mute":
		if !moderator || target < 0 || req.Muted == nil || room.participants[target].UserID == s.User {
			return false
		}
		room.muted[room.participants[target].UserID] = *req.Muted
		room.roster(refs)
		return true
	case "commit", "signal":
		if req.Data == nil || util.Length(*req.Data) > 49152 {
			return false
		}
		kind := "signal"
		if req.Action == "commit" {
			if idx != 0 || req.Epoch == nil || *req.Epoch != room.epoch {
				return false
			}
			room.epoch++
			kind = "mls"
		} else if target < 0 || target == idx {
			return false
		}
		for _, ref := range refs {
			if ref.ID != s.ID && room.has(ref.ID) >= 0 {
				room.message(ref, kind, s.ID, req.Data)
			}
		}
		if kind == "mls" {
			s.Send(bson.M{"type": "call", "chatId": s.room.id, "kind": "committed", "callId": room.id, "epoch": room.epoch})
		}
		return true
	}
	return false
}
