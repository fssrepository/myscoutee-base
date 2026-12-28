package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const UserNotificationCollection = "userNotifications"

type UserNotification struct {
	HiddenByBlock   bool               `json:"-" bson:"hiddenByBlock,omitempty"`
	ID              mongostore.MongoID `json:"id" bson:"_id"`
	SyncKey         string             `json:"syncKey" bson:"syncKey,omitempty"`
	AggregationKey  string             `json:"aggregationKey" bson:"aggregationKey,omitempty"`
	OutboxID        string             `json:"outboxId" bson:"outboxId"`
	RecipientUserID string             `json:"recipientUserId" bson:"recipientUserId"`
	Kind            string             `json:"kind" bson:"kind"`
	Category        string             `json:"category" bson:"category"`
	Title           string             `json:"title" bson:"title"`
	Message         string             `json:"message" bson:"message"`
	SenderUserID    string             `json:"senderUserId" bson:"senderUserId"`
	ActionPath      string             `json:"actionPath" bson:"actionPath"`
	SourceType      string             `json:"sourceType" bson:"sourceType"`
	SourceID        string             `json:"sourceId" bson:"sourceId"`
	Payload         map[string]string  `json:"payload" bson:"payload"`
	OccurrenceCount *int32             `json:"occurrenceCount,omitempty" bson:"occurrenceCount,omitempty"`
	Revision        *int64             `json:"revision,omitempty" bson:"revision,omitempty"`
	ReadAtISO       string             `json:"readAtIso" bson:"readAtIso"`
	CreatedDate     string             `json:"createdDate" bson:"createdDate"`
	CreatedUser     string             `json:"createdUser" bson:"createdUser"`
	UpdatedDate     string             `json:"updatedDate" bson:"updatedDate"`
	UpdatedUser     string             `json:"updatedUser" bson:"updatedUser"`
}
