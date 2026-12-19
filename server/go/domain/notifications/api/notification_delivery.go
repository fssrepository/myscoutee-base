package api

import "context"

type NotificationIntent struct {
	Type             string            `json:"type" bson:"type"`
	EntityType       string            `json:"entityType" bson:"entityType"`
	EntityID         string            `json:"entityId" bson:"entityId"`
	RecipientScope   string            `json:"recipientScope" bson:"recipientScope"`
	RecipientUserIDs []string          `json:"recipientUserIds" bson:"recipientUserIds"`
	Title            string            `json:"title" bson:"title"`
	Body             string            `json:"body" bson:"body"`
	ClickURL         string            `json:"clickUrl" bson:"clickUrl"`
	IconURL          string            `json:"iconUrl" bson:"iconUrl"`
	BadgeURL         string            `json:"badgeUrl" bson:"badgeUrl"`
	Tag              string            `json:"tag" bson:"tag"`
	Payload          map[string]string `json:"payload" bson:"payload"`
	CreatedUser      string            `json:"createdUser" bson:"createdUser"`
}

type Receipt struct{ ID, SyncKey string }
type NotificationDelivery interface {
	Enqueue(ctx context.Context, intent NotificationIntent) (*Receipt, error)
	EnqueueOnce(ctx context.Context, operationId string, intent NotificationIntent) (*Receipt, error)
}
