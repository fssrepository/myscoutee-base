package service

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type participantPurge struct {
	calls   []string
	failure error
}

func (p *participantPurge) RemoveParticipantInvites(_ context.Context, _ *mongo.Database, id string) error {
	p.calls = append(p.calls, "invites/"+id)
	return p.failure
}
func (p *participantPurge) RemoveExternalIDs(_ context.Context, _ *mongo.Database, id string) error {
	p.calls = append(p.calls, "external/"+id)
	return nil
}

func TestPurgeParticipantOwnership(t *testing.T) {
	if err := PurgeParticipantData(t.Context(), nil, " ", nil); err != nil {
		t.Fatal(err)
	}
	for _, failure := range []error{nil, io.ErrUnexpectedEOF} {
		db := mt.New(t, mt.Written(1), mt.Written(1), mt.Written(1), mt.Written(1))
		p := &participantPurge{failure: failure}
		want, commands := "invites/user,external/user", 4
		if failure != nil {
			want, commands = "invites/user", 2
		}
		if err := PurgeParticipantData(t.Context(), db.DB, "user", p); !errors.Is(err, failure) || strings.Join(p.calls, ",") != want || len(db.Commands) != commands {
			t.Fatal(err, p.calls, len(db.Commands))
		}
	}
}
