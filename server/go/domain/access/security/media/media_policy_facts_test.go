package media

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestMediaReadBeforeResourceLookup(t *testing.T) {
	for _, tc := range []struct {
		name, viewer, key string
		want              bool
	}{
		{"own draft", "alice", "private/images/alice/draft/upload/large.webp", true},
		{"public seed", "alice", "public/demo/image.webp", true},
		{"missing viewer", "", "public/demo/image.webp", false},
		{"invalid public path", "alice", "public/demo/../draft/image.webp", false},
		{"incomplete private path", "alice", "private/images/alice/draft", false},
		{"unknown category", "alice", "private/other/alice/draft/file", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			chat := service.Chats{Profile: bson.M{"userId": tc.viewer}}
			got, err := CanRead(t.Context(), chat, tc.key, nil)
			if err != nil || got != tc.want {
				t.Fatalf("CanRead = %t, %v, want %t", got, err, tc.want)
			}
		})
	}
}

func TestMediaResourceDecisionStopsChatFallback(t *testing.T) {
	const key = "private/images/owner/event/upload/large.webp"
	unavailable := errors.New("resource lookup unavailable")
	for _, tc := range []struct {
		name             string
		matched, allowed bool
		err              error
	}{
		{"resource allows", true, true, nil},
		{"resource denies", true, false, nil},
		{"resource unavailable", false, false, unavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			chat := service.Chats{Profile: bson.M{"userId": "viewer"}}
			check := func(_ context.Context, _ *mongo.Database, viewer bson.M, urls []string) (bool, bool, error) {
				if viewer["userId"] != "viewer" || !slices.Contains(urls, "/api/media/private?key="+key) || !slices.Contains(urls, "/api/media/private?key=private/images/owner/event/upload/original") {
					t.Fatalf("incorrect viewer or media variants: %v, %v", viewer, urls)
				}
				return tc.matched, tc.allowed, tc.err
			}
			got, err := CanRead(t.Context(), chat, key, check)
			if got != tc.allowed || !errors.Is(err, tc.err) {
				t.Fatalf("CanRead = %t, %v, want %t, %v", got, err, tc.allowed, tc.err)
			}
		})
	}
}
