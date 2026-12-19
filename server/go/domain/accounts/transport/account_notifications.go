package transport

import (
	"context"
	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"net/http"
	"slices"
)

const notificationRoot = "/_internal/v1/accounts/account-notifications/"
const notificationFailure = "ACCOUNT_NOTIFICATIONS_OUTCOME_UNKNOWN"

var AccountNotifications = support.Binding{Name: "account-notifications", Credential: "COMMAND_TOKEN"}

type notificationCommand struct {
	Scope     support.JobScope `json:"scope"`
	ID        string           `json:"id,omitempty"`
	IDs       []string         `json:"ids,omitempty"`
	AccountID string           `json:"accountId,omitempty"`
	Muted     *bool            `json:"muted,omitempty"`
	Delta     *int32           `json:"delta,omitempty"`
}
type senders struct {
	Values []api.Sender `json:"values"`
}
type decision struct {
	Value *bool `json:"value"`
}

func RegisterNotifications(mux *http.ServeMux, db bootstrap.Databases) error {
	commands := http.NewServeMux()
	for _, op := range []string{"senders", "muted", "set-muted", "increment-unread-counter"} {
		commands.HandleFunc("POST "+notificationRoot+op, support.Command(db, 2<<20, notificationFailure, func(ctx context.Context, database *mongo.Database, q notificationCommand) (any, error) {
			if !q.Scope.Valid() {
				return nil, support.ErrInvalid
			}
			owner := repository.NotificationProfiles{DB: database}
			switch op {
			case "senders":
				if q.IDs == nil || len(q.IDs) > 4096 || slices.ContainsFunc(q.IDs, func(v string) bool { return !id(v) }) {
					return nil, support.ErrInvalid
				}
				rows, err := owner.Senders(ctx, q.IDs)
				return senders{rows}, err
			case "muted":
				if !id(q.ID) {
					return nil, support.ErrInvalid
				}
				value, err := owner.Muted(ctx, q.ID)
				return decision{&value}, err
			case "set-muted":
				if !id(q.AccountID) || q.Muted == nil {
					return nil, support.ErrInvalid
				}
				return support.Receipt{Completed: true}, owner.SetMuted(ctx, q.AccountID, *q.Muted)
			case "increment-unread-counter":
				if !id(q.AccountID) || q.Delta == nil {
					return nil, support.ErrInvalid
				}
				return support.Receipt{Completed: true}, owner.IncrementUnreadCounter(ctx, q.AccountID, *q.Delta)
			}
			return nil, support.ErrInvalid
		}))
	}
	handler, err := AccountNotifications.Protect(commands)
	if err == nil {
		mux.Handle(notificationRoot, handler)
	}
	return err
}

type RemoteNotifications struct{ support.Remote }

func (r RemoteNotifications) call(ctx context.Context, op string, q notificationCommand, reply any) error {
	active := false
	q.Scope.Active = &active
	return r.Post(ctx, notificationRoot+op, "account-notifications."+op, 2<<20, 16<<20, q, reply)
}
func (r RemoteNotifications) Senders(ctx context.Context, ids []string) ([]api.Sender, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	var result senders
	if err := r.call(ctx, "senders", notificationCommand{IDs: ids}, &result); err != nil {
		return nil, err
	}
	if result.Values == nil {
		return nil, support.ErrInvalid
	}
	return result.Values, nil
}
func (r RemoteNotifications) Muted(ctx context.Context, id string) (bool, error) {
	var result decision
	if err := r.call(ctx, "muted", notificationCommand{ID: id}, &result); err != nil {
		return false, err
	}
	if result.Value == nil {
		return false, support.ErrInvalid
	}
	return *result.Value, nil
}
func (r RemoteNotifications) write(ctx context.Context, op string, q notificationCommand) error {
	var result support.Receipt
	if err := r.call(ctx, op, q, &result); err != nil {
		return err
	}
	if !result.Completed {
		return support.ErrInvalid
	}
	return nil
}
func (r RemoteNotifications) SetMuted(ctx context.Context, id string, v bool) error {
	return r.write(ctx, "set-muted", notificationCommand{AccountID: id, Muted: &v})
}
func (r RemoteNotifications) IncrementUnreadCounter(ctx context.Context, id string, v int32) error {
	if v == 0 {
		return nil
	}
	return r.write(ctx, "increment-unread-counter", notificationCommand{AccountID: id, Delta: &v})
}
