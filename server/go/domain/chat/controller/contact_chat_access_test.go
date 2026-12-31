package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestChatAccessSnapshotWithAndWithoutAddressBook(t *testing.T) {
	for _, withContacts := range []bool{false, true} {
		name := "standalone"
		if withContacts {
			name = "with contacts"
		}
		t.Run(name, func(t *testing.T) {
			auth, db := accounttest.New(t,
				mt.Rows(document.ChatAccessCollection,
					bson.M{"_id": "6:memberpeer", "leftUserId": "member", "rightUserId": "peer", "requestedBy": "peer", "status": "pending", "version": 1},
					bson.M{"_id": "6:memberother", "leftUserId": "member", "rightUserId": "other", "requestedBy": "other", "status": "pending"}),
				mt.Rows("users", bson.M{"userId": "member", "contactRequestsPending": 1},
					bson.M{"userId": "peer", "name": "Sam", "email": "private"}, bson.M{"userId": "other", "workspaceGroupId": "different"}))
			var contacts func(context.Context, *mongo.Database, string) ([]dto.NavigatorContact, error)
			if withContacts {
				contacts = func(_ context.Context, database *mongo.Database, actor string) ([]dto.NavigatorContact, error) {
					if database != db.DB || actor != "member" {
						t.Fatal("wrong address book")
					}
					return []dto.NavigatorContact{{UserID: "saved"}}, nil
				}
			}
			mux := http.NewServeMux()
			ChatState{}.RegisterChatAccess(mux, auth, contacts)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member("GET", "/navigator/chat-access?userId=peer", ""))
			var snapshot dto.ContactChatAccessSnapshot
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &snapshot) != nil || snapshot.PendingCount != 1 || len(snapshot.Records) != 1 {
				t.Fatalf("got %d %s", w.Code, w.Body.String())
			}
			peer := snapshot.Records[0].Contact
			if peer.UserID != "peer" || peer.Name != "Sam" || peer.Methods == nil || len(peer.Methods) != 0 {
				t.Fatal("wrong peer summary", peer)
			}
			if snapshot.Contacts == nil || (withContacts && (len(snapshot.Contacts) != 1 || snapshot.Contacts[0].UserID != "saved")) || (!withContacts && len(snapshot.Contacts) != 0) {
				t.Fatal("wrong contacts", snapshot.Contacts)
			}
			if len(db.Commands) != 3 || db.Commands[1].Lookup("filter", "$or", "0", "leftUserId").StringValue() != "member" {
				t.Fatal("unexpected snapshot reads", db.Commands)
			}
		})
	}
}

func TestChatAccessInvalidRequestDoesNotReadData(t *testing.T) {
	auth, db := accounttest.New(t)
	mux := http.NewServeMux()
	ChatState{}.RegisterChatAccess(mux, auth, nil)
	for _, body := range []string{"{", `{"action":"request"} {}`} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, accounttest.Member("PUT", "/navigator/chat-access/peer", body))
		if w.Code != 400 || len(db.Commands) != 1 {
			t.Fatalf("status %d, commands %d", w.Code, len(db.Commands))
		}
	}
}

func TestEventRequestsAreOnlyVisibleToPendingRecipients(t *testing.T) {
	rows := []any{}
	for _, status := range []string{"pending", "rejected", "approved"} {
		rows = append(rows, bson.M{"_id": status, "eventId": "e", "leftUserId": "peer", "rightUserId": "member", "requestedBy": "peer", "message": "Dinner", "status": status})
	}
	rows = append(rows, bson.M{"_id": "sent", "eventId": "out", "leftUserId": "member", "rightUserId": "peer", "requestedBy": "member", "status": "pending"},
		bson.M{"_id": "expired", "eventId": "old", "leftUserId": "peer", "rightUserId": "member", "requestedBy": "peer", "status": "pending", "expiresAtIso": "2000-01-01T00:00:00Z"})
	auth, _ := accounttest.New(t, mt.Rows(document.ChatAccessCollection, rows...), mt.Rows("users", bson.M{"userId": "member"}, bson.M{"userId": "peer", "name": "Sam"}))
	mux := http.NewServeMux()
	ChatState{}.RegisterChatAccess(mux, auth, nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, accounttest.Member("GET", "/navigator/chat-access", ""))
	var data dto.ContactChatAccessSnapshot
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil || len(data.Records) != 1 || data.Records[0].EventID != "e" || data.Records[0].Message != "Dinner" || data.Records[0].Contact.Name != "Sam" || data.PendingCount != 0 {
		t.Fatal(w.Code, w.Body.String())
	}
}
