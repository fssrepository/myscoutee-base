package transport

import (
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/transport"
)

const Enqueue = "/_internal/v1/notifications/outbox/enqueue"
const Once = "/_internal/v1/notifications/outbox/enqueue-once"
const MaxRequest = 1 << 20

type Command struct {
	Context     platform.JobContext     `json:"context"`
	OperationID string                  `json:"operationId"`
	Intent      *api.NotificationIntent `json:"intent"`
}

type Receipt struct {
	ID      string `json:"id"`
	SyncKey string `json:"syncKey"`
}

type Result struct {
	Completed bool     `json:"completed"`
	Receipt   *Receipt `json:"receipt,omitempty"`
}

func (c Command) Valid() bool {
	if !c.Context.Valid() || util.Length(c.OperationID) > 4096 {
		return false
	}
	v := c.Intent
	if v == nil {
		return true
	}
	for _, s := range []string{v.Type, v.EntityType, v.EntityID, v.RecipientScope, v.CreatedUser} {
		if util.Length(s) > 512 {
			return false
		}
	}
	for _, s := range []string{v.ClickURL, v.IconURL, v.BadgeURL, v.Tag} {
		if util.Length(s) > 4096 {
			return false
		}
	}
	if v.RecipientUserIDs != nil && !platform.ValidIDs(v.RecipientUserIDs) || util.Length(v.Title) > 16384 || util.Length(v.Body) > 65536 || len(v.Payload) > 256 {
		return false
	}
	for k, s := range v.Payload {
		if util.Length(k) > 512 || util.Length(s) > 16384 {
			return false
		}
	}
	return true
}
