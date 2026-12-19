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
	owner := httptest.NewServer(mux)
	defer owner.Close()
	client, err := transport.NewClient(owner.URL, token, true, time.Second, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	for _, want := range []*mongo.Database{db.Real, db.Demo} {
		if err := PurgeUserChatActivity.Run(t.Context(), client.For(want == db.Demo), nil, "fixture"); err != nil {
			t.Fatal(err)
		}
		if <-selected != want {
			t.Fatal("cleanup reached the other database")
		}
	}
	owner.Close()
	if err := PurgeUserChatActivity.Run(t.Context(), client.For(true), nil, "fixture"); err == nil {
		t.Fatal("unavailable owner acknowledged cleanup")
	}
}
