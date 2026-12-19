package transport

import (
	"context"
	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"net/http"
)

// PrivacyAction binds one declared account-purge operation to its owner.
type PrivacyAction struct {
	Binding
	Path, Operation string
}
type Cleanup func(context.Context, *mongo.Database, string) error

func (a PrivacyAction) Register(mux *http.ServeMux, db bootstrap.Databases, cleanup Cleanup) error {
	handler, err := a.Protect(Command(db, 2<<20, "PURGE_OUTCOME_UNKNOWN", func(ctx context.Context, database *mongo.Database, q UserCommand) (any, error) {
		if !q.Valid() {
			return nil, ErrInvalid
		}
		return Receipt{Completed: true}, cleanup(ctx, database, q.UserID)
	}))
	if err == nil {
		mux.Handle("POST "+a.Path, handler)
	}
	return err
}
func (a PrivacyAction) Run(ctx context.Context, remote Remote, group *string, user string) error {
	active := true
	q := UserCommand{Scope: JobScope{Active: &active, GroupID: group}, UserID: user}
	if !q.Valid() {
		return ErrInvalid
	}
	var receipt Receipt
	if err := remote.Post(ctx, a.Path, a.Name+"."+a.Operation, 2<<20, 8<<20, q, &receipt); err != nil {
		return err
	}
	if !receipt.Completed {
		return ErrInvalid
	}
	return nil
}
