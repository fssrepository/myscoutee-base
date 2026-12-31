package transport

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/transport"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestPurgeRequiresSelectedOwner(t *testing.T) {
	token := strings.Repeat("x", 43)
	t.Setenv("MYSCOUTEE_REMOTE_CHAT_PRIVACY_COMMAND_TOKEN", token)
	db := bootstrap.Databases{Real: new(mongo.Database), Demo: new(mongo.Database)}
	mux := http.NewServeMux()
	selected := make(chan *mongo.Database, 2)
	err := PurgeUserChatActivity.Register(mux, db, func(_ context.Context, database *mongo.Database, user string) error {
		if user != "fixture" {
			return transport.ErrInvalid
		}
		selected <- database
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	client, err := transport.NewClient("https://chat.test", token, true, time.Second, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	client = client.WithTransport(testhttp.Handler(mux))
	defer client.Close()
	for _, want := range []*mongo.Database{db.Real, db.Demo} {
		if err := PurgeUserChatActivity.Run(t.Context(), client.For(want == db.Demo), nil, "fixture"); err != nil {
			t.Fatal(err)
		}
		if <-selected != want {
			t.Fatal("cleanup reached the other database")
		}
	}
	client = client.WithTransport(testhttp.Transport(func(*http.Request) (*http.Response, error) { return nil, context.Canceled }))
	if err := PurgeUserChatActivity.Run(t.Context(), client.For(true), nil, "fixture"); err == nil {
		t.Fatal("unavailable owner acknowledged cleanup")
	}
}

func TestChatPrivacyReportsFailedPurge(t *testing.T) {
	token := strings.Repeat("x", 43)
	t.Setenv("MYSCOUTEE_REMOTE_CHAT_PRIVACY_COMMAND_TOKEN", token)
	t.Setenv("SPRING_PROFILES_ACTIVE", "test")
	for _, enabled := range []string{"true", "false"} {
		t.Setenv("MEDIA_ENABLED", enabled)
		f := mt.New(t, mt.Failure())
		mux := http.NewServeMux()
		if err := RegisterPrivacy(mux, bootstrap.Databases{Demo: f.DB}); err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", PurgeUserChatActivity.Path, strings.NewReader(`{"scope":{"active":true},"userId":"user"}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set(transport.ModeHeader, string(transport.Demo))
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != 503 || len(f.Commands) != 1 {
			t.Fatal(w.Code, len(f.Commands))
		}
	}
}
