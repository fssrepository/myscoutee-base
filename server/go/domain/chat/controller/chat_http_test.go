package controller

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestContactDecisionReturnsTheAcceptedRoom(t *testing.T) {
	users := mt.Rows("users", bson.M{"userId": "member"}, bson.M{"userId": "peer"})
	for _, tc := range []struct {
		action, peer, status, requester string
		room                            bool
	}{
		{"approve", "peer", "approved", "peer", true}, {" approve ", "peer", "approved", "peer", true},
		{"approve", "%20peer%20", "approved", "peer", true},
		{"request", "peer", "pending", "member", true}, {" request ", "peer", "pending", "member", true},
		{"reject", "peer", "rejected", "peer", false},
	} {
		t.Run(tc.action+"/"+tc.peer, func(t *testing.T) {
			row := mt.Rows(document.ChatAccessCollection, bson.M{"_id": "6:memberpeer", "leftUserId": "member", "rightUserId": "peer", "requestedBy": tc.requester, "status": tc.status, "version": int64(1)})
			copies := []any{api.Chat{ChatID: "direct", OwnerUserID: "member", Title: "Peer", ChannelType: "contact", MemberIDs: []string{"member", "peer"}}}
			if tc.status == "approved" {
				copies = append(copies, api.Chat{ChatID: "direct", OwnerUserID: "peer", Title: "Member", ChannelType: "contact", MemberIDs: []string{"member", "peer"}})
			}
			room := mt.Rows(api.ChatCollection, copies...)
			auth, db := accounttest.New(t, users, mt.Rows(repository.ContactOperations), row, row, users, room)
			mux := http.NewServeMux()
			ChatState{}.RegisterChatAccess(mux, auth, nil)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member("PUT", "/navigator/chat-access/"+tc.peer, `{"action":"`+tc.action+`","version":1}`))
			var snap dto.ContactChatAccessSnapshot
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &snap) != nil || len(snap.Records) != 1 || (snap.Chat["id"] == "direct") != tc.room {
				t.Fatal(w.Code, w.Body, len(db.Commands))
			}
		})
	}
}

func TestChatAccessAndBlockListFailures(t *testing.T) {
	users := mt.Rows("users", bson.M{"userId": "member"})
	for _, tc := range []struct {
		name, method, path string
		status             int
		replies            []bson.D
	}{
		{"unavailable", "GET", "/chat-access", 503, []bson.D{mt.Failure()}},
		{"contacts", "GET", "/chat-access", 503, []bson.D{mt.Rows(document.ChatAccessCollection), users}},
		{"peer", "PUT", "/chat-access/peer", 404, []bson.D{users}},
		{"bad page", "GET", "/contacts/blocked?limit=invalid", 400, nil},
		{"blocked offline", "GET", "/contacts/blocked", 503, []bson.D{mt.Failure()}},
		{"blocked", "GET", "/contacts/blocked", 200, []bson.D{mt.Rows("users", bson.M{"userId": "peer", "name": "Peer", "email": "private"})}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, db := accounttest.New(t, tc.replies...)
			mux := http.NewServeMux()
			ChatState{}.RegisterChatAccess(mux, auth, func(context.Context, *mongo.Database, string) ([]dto.NavigatorContact, error) {
				if tc.name != "contacts" {
					t.Error("unexpected address book read")
				}
				return nil, errors.New("offline")
			})
			req := accounttest.Member(tc.method, "/navigator"+tc.path, `{"action":"request"}`)
			if strings.Contains(tc.path, "blocked") {
				req = accounts.WithDelegatedActor(req, &accounts.Principal{User: bson.M{"userId": "member", "blockedUserIds": bson.A{"peer"}}})
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req)
			if w.Code != tc.status || len(db.Commands) != len(tc.replies)+1 {
				t.Fatal(w.Code, w.Body, db.Commands)
			}
			if tc.status == 200 && (!strings.Contains(w.Body.String(), `"name":"Peer"`) || strings.Contains(w.Body.String(), "private")) {
				t.Fatal(w.Body)
			}
		})
	}
}

func TestChatDeviceDestinations(t *testing.T) {
	const path = "/activities/chats/devices"
	ios := func(n int) string {
		return `{"platform":"ios-native","firebaseToken":"` + strings.Repeat("x", n) + `"}`
	}
	user := mt.Rows("users", bson.M{"_id": "member", "devices": bson.A{bson.M{"deviceId": "phone", "firebaseToken": "one"}, bson.M{"deviceId": "second", "huaweiToken": "two"}}})
	for _, tc := range []struct {
		name, method, suffix, body string
		status                     int
		replies                    []bson.D
	}{
		{"empty", "POST", "", "", 400, nil},
		{"second document", "POST", "", `{"deviceId":"phone"} {}`, 400, nil},
		{"mixed", "POST", "", `{"firebaseToken":"one","huaweiToken":"two"}`, 400, nil},
		{"provider mismatch", "POST", "", `{"huaweiToken":"two"}`, 400, nil},
		{"token mismatch", "POST", "", `{"platform":"huawei-native","firebaseToken":"one"}`, 400, nil},
		{"empty destination", "POST", "", "{}", 200, nil},
		{"oversize", "POST", "", ios(8189), 400, nil},
		{"limit", "POST", "", ios(8188), 200, []bson.D{user, mt.Written(1)}},
		{"unavailable", "POST", "", `{"deviceId":"one"}`, 503, []bson.D{mt.Failure()}},
		{"register", "POST", "", `{"deviceId":" phone ","firebaseToken":" fresh ","platform":"ios-native","notificationsEnabled":false}`, 200, []bson.D{user, mt.Written(1)}},
		{"huawei", "POST", "", `{"platform":"huawei-native","huaweiToken":" new ","deviceId":"second"}`, 200, []bson.D{user, mt.Written(1)}},
		{"query", "DELETE", "?deviceId=phone&firebaseToken=one", "", 200, []bson.D{user, mt.Written(1)}},
		{"body", "DELETE", "?deviceId=phone", `{"huaweiToken":"two"}`, 200, []bson.D{user, mt.Written(1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, db := accounttest.New(t, tc.replies...)
			mux := http.NewServeMux()
			RegisterDevices(mux, auth)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member(tc.method, path+tc.suffix, tc.body))
			if w.Code != tc.status || len(db.Commands) != len(tc.replies)+1 {
				t.Fatal(w.Code, len(db.Commands))
			}
			if len(tc.replies) != 2 {
				return
			}
			if db.Commands[1].Lookup("filter", "userId").StringValue() != "member" {
				t.Fatal(db.Commands[1])
			}
			devices := db.Commands[2].Lookup("updates", "0", "u", "$set", "devices").Array()
			first := devices.Index(0).Document()
			switch tc.name {
			case "register":
				if first.Lookup("deviceId").StringValue() != "phone" || first.Lookup("firebaseToken").StringValue() != "fresh" || first.Lookup("notificationsEnabled").Boolean() {
					t.Fatal(first)
				}
			case "huawei":
				if devices.Index(1).Document().Lookup("huaweiToken").StringValue() != "new" {
					t.Fatal(devices)
				}
			case "query", "body":
				keep := "second"
				if tc.name == "body" {
					keep = "phone"
				}
				if values, err := devices.Values(); err != nil || len(values) != 1 || first.Lookup("deviceId").StringValue() != keep {
					t.Fatal(devices)
				}
			}
		})
	}
}

func TestDeviceWithoutProfileSkipsOwner(t *testing.T) {
	auth, f := accounttest.New(t)
	mux := http.NewServeMux()
	RegisterDevices(mux, auth)
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/activities/chats/devices", strings.NewReader(`{"deviceId":"phone"}`))
	mux.ServeHTTP(w, accounts.WithDelegatedActor(r, &accounts.Principal{}))
	if w.Code != 200 || len(f.Commands) != 1 {
		t.Fatal(w.Code, len(f.Commands))
	}
}
