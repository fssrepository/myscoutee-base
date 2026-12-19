package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const NotificationOutboxItemCollection = "notificationOutbox"

type NotificationOutboxItem struct {
	BaseGroupID               string                       `json:"baseGroupId" bson:"baseGroupId"`
	ID                        mongostore.MongoID           `json:"id" bson:"_id"`
	SyncKey                   string                       `json:"syncKey" bson:"syncKey,omitempty"`
	NotificationType          string                       `json:"notificationType" bson:"notificationType"`
	EntityType                string                       `json:"entityType" bson:"entityType"`
	EntityID                  string                       `json:"entityId" bson:"entityId"`
	RecipientScope            string                       `json:"recipientScope" bson:"recipientScope"`
	RecipientUserIDs          []string                     `json:"recipientUserIds" bson:"recipientUserIds"`
	FirebaseDeliveryRequested *bool                        `json:"firebaseDeliveryRequested,omitempty" bson:"firebaseDeliveryRequested,omitempty"`
	FirebaseDevices           map[string]map[string]string `json:"firebaseDevices" bson:"firebaseDevices"`
	DeliveryStrategy          string                       `json:"deliveryStrategy" bson:"deliveryStrategy"`
	TopicName                 string                       `json:"topicName" bson:"topicName"`
	Title                     string                       `json:"title" bson:"title"`
	Body                      string                       `json:"body" bson:"body"`
	ClickURL                  string                       `json:"clickUrl" bson:"clickUrl"`
	IconURL                   string                       `json:"iconUrl" bson:"iconUrl"`
	BadgeURL                  string                       `json:"badgeUrl" bson:"badgeUrl"`
	Tag                       string                       `json:"tag" bson:"tag"`
	Payload                   map[string]string            `json:"payload" bson:"payload"`
	PayloadHash               string                       `json:"payloadHash" bson:"payloadHash"`
	CollapseKey               string                       `json:"collapseKey" bson:"collapseKey"`
	Status                    string                       `json:"status" bson:"status"`
	PendingCounterTracked     *bool                        `json:"pendingCounterTracked,omitempty" bson:"pendingCounterTracked,omitempty"`
	RetryCount                *int32                       `json:"retryCount,omitempty" bson:"retryCount,omitempty"`
	NextRetryAt               string                       `json:"nextRetryAt" bson:"nextRetryAt"`
	LockedUntil               string                       `json:"lockedUntil" bson:"lockedUntil"`
	LastError                 string                       `json:"lastError" bson:"lastError"`
	TokenSuccessCount         *int32                       `json:"tokenSuccessCount,omitempty" bson:"tokenSuccessCount,omitempty"`
	TokenFailureCount         *int32                       `json:"tokenFailureCount,omitempty" bson:"tokenFailureCount,omitempty"`
	StartedDate               string                       `json:"startedDate" bson:"startedDate"`
	SentDate                  string                       `json:"sentDate" bson:"sentDate"`
	CreatedDate               string                       `json:"createdDate" bson:"createdDate"`
	CreatedUser               string                       `json:"createdUser" bson:"createdUser"`
	UpdatedDate               string                       `json:"updatedDate" bson:"updatedDate"`
	UpdatedUser               string                       `json:"updatedUser" bson:"updatedUser"`
}
