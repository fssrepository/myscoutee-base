package transport

import (
	"context"
	"maps"
	"net/http"
	"slices"
	"strings"

	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

const notificationRoot = "/_internal/v1/accounts/account-notifications/"
const notificationFailure = "ACCOUNT_NOTIFICATIONS_OUTCOME_UNKNOWN"

var AccountNotifications = support.Binding{Name: "account-notifications", Credential: "COMMAND_TOKEN"}

type notificationCommand struct {
	Scope         support.JobScope `json:"scope"`
	ID            string           `json:"id,omitempty"`
	IDs           []string         `json:"ids,omitempty"`
	AccountID     string           `json:"accountId,omitempty"`
	Muted         *bool            `json:"muted,omitempty"`
	AccountIDs    []string         `json:"accountIds,omitempty"`
	InvalidTokens []string         `json:"invalidTokens,omitempty"`
	Delta         *int32           `json:"delta,omitempty"`
}
type recipients struct {
	Values []api.Recipient `json:"values"`
}
type senders struct {
	Values []api.Sender `json:"values"`
}
type decision struct {
	Value *bool `json:"value"`
}

func RegisterNotifications(mux *http.ServeMux, db bootstrap.Databases) error {
	commands := http.NewServeMux()
	for _, op := range []string{"recipients", "remove-invalid-push-tokens", "senders", "muted", "set-muted", "increment-unread-counter"} {
		commands.HandleFunc("POST "+notificationRoot+op, support.Command(db, 2<<20, notificationFailure, notificationHandler(op)))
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
func (r RemoteNotifications) Recipients(ctx context.Context, ids []string) ([]api.Recipient, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	var result recipients
	if err := r.call(ctx, "recipients", notificationCommand{IDs: ids}, &result); err != nil {
		return nil, err
	}
	if result.Values == nil {
		return nil, support.ErrInvalid
	}
	return result.Values, nil
}

func (r RemoteNotifications) RemoveInvalidPushTokens(ctx context.Context, ids []string, bad map[string]bool) (*api.TokenCleanup, error) {
	var result api.TokenCleanup
	if len(ids) == 0 || len(bad) == 0 {
		return &result, nil
	}
	err := r.call(ctx, "remove-invalid-push-tokens", notificationCommand{AccountIDs: ids, InvalidTokens: slices.Collect(maps.Keys(bad))}, &result)
	return &result, err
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

func notificationHandler(op string) func(context.Context, *mongo.Database, notificationCommand) (any, error) {
	return func(ctx context.Context, database *mongo.Database, q notificationCommand) (any, error) {
		if !q.Scope.Valid() {
			return nil, support.ErrInvalid
		}
		owner := repository.NotificationProfiles{DB: database}
		switch op {
		case "remove-invalid-push-tokens":
			if len(q.AccountIDs) == 0 || len(q.AccountIDs) > 4096 || slices.ContainsFunc(q.AccountIDs, func(v string) bool { return !id(v) }) || len(q.InvalidTokens) == 0 || len(q.InvalidTokens) > 4096 {
				return nil, support.ErrInvalid
			}
			bad := make(map[string]bool, len(q.InvalidTokens))
			for _, v := range q.InvalidTokens {
				if len(v) > 8192 || strings.TrimSpace(v) == "" {
					return nil, support.ErrInvalid
				}
				bad[v] = true
			}
			removed, changed, err := (service.Devices{DB: database}).RemoveInvalid(ctx, q.AccountIDs, bad)
			return api.TokenCleanup{RemovedTokens: int32(removed), ChangedUsers: int32(changed)}, err
		case "recipients", "senders":
			if q.IDs == nil || len(q.IDs) > 4096 || slices.ContainsFunc(q.IDs, func(v string) bool { return !id(v) }) {
				return nil, support.ErrInvalid
			}
			if op == "recipients" {
				rows, err := owner.Recipients(ctx, q.IDs)
				return recipients{rows}, err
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
	}
}
