package transport

import (
	"context"
	"net/http"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

const consentsPath = "/_internal/v1/accounts/account-consents/"

var AccountConsents = support.Binding{Name: "account-consents", Credential: "COMMAND_TOKEN"}

type consentCommand struct {
	Scope      support.JobScope `json:"scope"`
	UserID     string           `json:"userId"`
	RevisionID string           `json:"revisionId"`
	Version    *int32           `json:"version,omitempty"`
	Optional   []string         `json:"optionalSections,omitempty"`
	Source     string           `json:"source,omitempty"`
}
type consentResult struct {
	Resolved bool         `json:"resolved"`
	Value    *api.Consent `json:"value"`
}

func RegisterConsents(mux *http.ServeMux, db bootstrap.Databases) error {
	commands := http.NewServeMux()
	for _, operation := range []string{"revision", "latest", "record"} {
		commands.HandleFunc("POST "+consentsPath+operation, support.Command(db, 2<<20, "ACCOUNT_CONSENTS_UNAVAILABLE", func(ctx context.Context, database *mongo.Database, q consentCommand) (any, error) {
			if !q.Scope.Valid() || !id(q.UserID) || util.Length(q.RevisionID) > 512 {
				return nil, support.ErrInvalid
			}
			owner := service.Consents{DB: database}
			var value *api.Consent
			var err error
			switch operation {
			case "record":
				if q.Version == nil || !id(q.RevisionID) || len(q.Optional) > 4096 || util.Length(q.Source) > 8192 {
					return nil, support.ErrInvalid
				}
				for _, v := range q.Optional {
					if util.Length(v) > 512 {
						return nil, support.ErrInvalid
					}
				}
				value, err = owner.Record(ctx, q.UserID, q.RevisionID, *q.Version, q.Optional, q.Source)
			case "latest":
				value, err = owner.Latest(ctx, q.UserID)
			case "revision":
				value, err = owner.ForRevisionOrLatest(ctx, q.UserID, q.RevisionID)
			}
			return consentResult{true, value}, err
		}))
	}
	handler, err := AccountConsents.Protect(commands)
	if err == nil {
		mux.Handle(consentsPath, handler)
	}
	return err
}

type RemoteConsents struct{ support.Remote }

func (r RemoteConsents) call(ctx context.Context, op string, q consentCommand) (*api.Consent, error) {
	var result consentResult
	active := false
	q.Scope.Active = &active
	if err := r.Post(ctx, consentsPath+op, "account-consents."+op, 2<<20, 8<<20, q, &result); err != nil {
		return nil, err
	}
	if !result.Resolved || op == "record" && result.Value == nil {
		return nil, support.ErrInvalid
	}
	return result.Value, nil
}
func (r RemoteConsents) ForRevisionOrLatest(ctx context.Context, user, id string) (*api.Consent, error) {
	return r.call(ctx, "revision", consentCommand{UserID: user, RevisionID: id})
}
func (r RemoteConsents) Record(ctx context.Context, user, id string, version int32, optional []string, source string) (*api.Consent, error) {
	return r.call(ctx, "record", consentCommand{UserID: user, RevisionID: id, Version: &version, Optional: optional, Source: source})
}
