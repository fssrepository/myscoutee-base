package controller

import (
	"context"
	"net/http/httptest"
	"testing"

	mediaauth "github.com/fssrepository/myscoutee-base/server/go/common/security/media"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type privateStore struct {
	simpleStore
	reads int
}

func (s *privateStore) Get(ctx context.Context, key string) (*api.StoredMediaObject, error) {
	s.reads++
	return s.simpleStore.Get(ctx, key)
}

func TestPrivateMediaAccess(t *testing.T) {
	const own = "private/images/viewer/draft/original"
	const profile = "private/images/owner/owner/medium.webp"
	const forwarded = "private/audio/owner/room/clip"
	user := mt.Rows("users", bson.M{"userId": "viewer"})
	friendsOnly := mt.Rows("users", bson.M{"userId": "owner", "profileStatus": "Friends Only"})
	policy := mt.Rows("accessPolicyDefinitions", bson.M{"permission": "media.read", "resourceType": "media", "required": bson.A{"actorMatchesSubject", "noExplicitDeny", "actorCanReadMedia"}})
	grants := mt.Rows("accessGrants")
	ref := mt.Rows("chatMessages", bson.M{"chatId": "room"})
	for _, tc := range []struct {
		name, viewer, key string
		status            int
		replies           []bson.D
	}{
		{"anonymous", "", own, 401, nil},
		{"invalid key", "viewer", "private/../file", 400, nil},
		{"viewer unavailable", "viewer", own, 503, []bson.D{mt.Failure()}},
		{"viewer missing", "viewer", own, 403, []bson.D{mt.Rows("users"), mt.Rows("users")}},
		{"different account", "viewer", own, 403, []bson.D{mt.Rows("users", bson.M{"userId": "other"})}},
		{"policy unavailable", "viewer", own, 503, []bson.D{user, mt.Failure()}},
		{"missing policy", "viewer", own, 403, []bson.D{user, mt.Rows("accessPolicyDefinitions")}},
		{"owner denied", "viewer", own, 403, []bson.D{user, policy, mt.Rows("accessGrants", bson.M{"effect": "deny"})}},
		{"own draft", "viewer", own, 200, []bson.D{user, policy, grants}},
		{"independent access check", "viewer", profile, 403, []bson.D{user, mt.Rows("users"), mt.Rows("accessPolicyDefinitions", bson.M{"permission": "media.read", "resourceType": "media"}), grants}},
		{"private document", "viewer", "private/documents/owner/entity/document", 503, []bson.D{user, mt.Failure()}},
		{"owner missing", "viewer", profile, 403, []bson.D{user, mt.Rows("users"), policy, grants}},
		{"unknown profile visibility", "viewer", profile, 403, []bson.D{user, mt.Rows("users", bson.M{"userId": "owner"}), policy, grants}},
		{"not friends", "viewer", profile, 403, []bson.D{user, friendsOnly, mt.Rows("userFriendships"), policy, grants}},
		{"friendship unavailable", "viewer", profile, 503, []bson.D{user, friendsOnly, mt.Failure()}},
		{"friend", "viewer", profile, 200, []bson.D{user, friendsOnly, mt.Rows("userFriendships", bson.M{"_id": "pair"}), policy, grants}},
		{"references unavailable", "viewer", forwarded, 503, []bson.D{user, mt.Failure()}},
		{"room unavailable", "viewer", forwarded, 503, []bson.D{user, ref, mt.Failure()}},
		{"no membership", "viewer", forwarded, 403, []bson.D{user, ref, mt.Rows("chats", bson.M{"id": "room", "ownerUserId": "other"}), policy, grants}},
		{"one live reference", "viewer", forwarded, 200, []bson.D{user,
			mt.Rows("chatMessages", bson.M{"chatId": "deleted", "deletedAtIso": "2026-01-01T00:00:00Z"}, bson.M{"chatId": "room"}),
			mt.Rows("chats", bson.M{"id": "room", "ownerUserId": "viewer"}), policy, grants}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, db := accounttest.New(t, tc.replies...)
			store := &privateStore{simpleStore: simpleStore{key: tc.key, file: &api.StoredMediaObject{ContentType: "application/octet-stream", Bytes: []byte("private")}}}
			r := httptest.NewRequest("GET", "/media/private?key="+api.EncodedKey(tc.key), nil)
			if tc.viewer != "" {
				r = mediaauth.WithViewer(r, tc.viewer, false)
			}
			w := httptest.NewRecorder()
			(Media{store: store}).private(w, r, auth.Select(r))
			if w.Code != tc.status || len(db.Commands) != 1+len(tc.replies) {
				t.Fatalf("status %d, commands %v", w.Code, db.Commands)
			}
			if tc.status != 200 {
				if store.reads != 0 || w.Body.Len() != 0 || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("denied media read: %d reads, %v", store.reads, w)
				}
				return
			}
			filter := db.Commands[len(db.Commands)-1].Lookup("filter").Document()
			if filter.Lookup("resourceId").StringValue() != tc.key || filter.Lookup("subjectUserId").StringValue() != tc.viewer {
				t.Fatal(filter)
			}
			if store.reads != 1 || w.Body.String() != "private" || w.Header().Get("Cache-Control") != "no-store, private" {
				t.Fatal(w)
			}
		})
	}
}
