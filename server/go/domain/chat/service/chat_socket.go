package service

import (
	"cmp"
	"context"
	"encoding/json"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
)

func (c Chats) SocketRequest(ctx context.Context, s *Session, data []byte) {
	id := s.room.id
	var request struct {
		dto.MessageRequest
		Type       string          `json:"type"`
		MessageID  string          `json:"messageId"`
		ClientID   string          `json:"clientId"`
		MessageIDs []string        `json:"messageIds"`
		Typing     bool            `json:"typing"`
		Call       json.RawMessage `json:"call"`
	}
	fail := func(reason string) {
		frame := SocketFrame("error", id)
		frame["messageId"], frame["clientId"], frame["error"] = mapper.Nullable(request.MessageID), mapper.Nullable(request.ClientID), reason
		s.Send(frame)
	}
	if json.Unmarshal(data, &request) != nil {
		fail("Invalid chat request.")
		return
	}
	action := strings.ToLower(strings.TrimSpace(request.Type))
	switch action {
	case "call":
		if !c.call(ctx, s, request.Call) {
			s.Send(bson.M{"type": "call", "chatId": id, "kind": "error", "error": "Chat call request failed."})
		}
		return
	case "read", "typing":
		snapshot, status := c.Require(ctx, id)
		if status != 200 {
			fail("Chat not found.")
			return
		}
		if action == "read" {
			ids := util.DistinctIDs(request.MessageIDs)
			if len(ids) == 0 {
				return
			}
			messages, err := repository.Messages(ctx, c.DB, id, ids)
			if err == nil {
				_, err = c.markRead(ctx, snapshot, messages, "", false)
			}
			if err != nil {
				fail("Unable to store chat update.")
			}
		} else {
			u := snapshot.Actor
			name := cmp.Or(mapper.Text(u, "name"), s.User)
			c.publish(ctx, bson.M{"type": "typing", "chatId": id, "senderId": s.User, "senderName": name, "senderInitials": cmp.Or(mapper.Text(u, "initials"), mapper.MessageInitials(name)), "senderGender": mapper.Gender(mapper.Text(u, "gender")), "typing": request.Typing}, snapshot.Records)
		}
		return
	case "message", "":
		if strings.TrimSpace(request.Text) == "" && len(request.Attachments) == 0 {
			return
		}
		action = "send"
	case "edit", "delete", "pin", "reaction", "attachments":
	default:
		return
	}
	m, status := c.WriteMessage(ctx, id, request.MessageID, action, s.User, request.ClientID, request.MessageRequest)
	if status != 200 {
		reason := "Unable to store chat update."
		switch status {
		case 403:
			reason = "Authenticated user is not allowed to change messages in this chat."
		case 404:
			reason = "Message not found."
		case 400:
			reason = "Invalid chat request."
		}
		fail(reason)
		return
	}
	frame := SocketFrame("ack", id)
	frame["message"], frame["messageId"], frame["clientId"] = m, m["id"], m["clientId"]
	s.Send(frame)
}
