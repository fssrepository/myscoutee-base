package document

import (
	"time"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
)

const IntegrationWebhookDeliveryCollection = "integrationWebhookDeliveries"

type IntegrationWebhookDelivery struct {
	ID                     mongostore.MongoID `json:"id" bson:"_id"`
	SubscriptionID         string             `json:"subscriptionId" bson:"subscriptionId"`
	OwnerUserID            string             `json:"ownerUserId" bson:"ownerUserId"`
	EventType              string             `json:"eventType" bson:"eventType"`
	ResourceType           string             `json:"resourceType" bson:"resourceType"`
	ResourceExternalID     string             `json:"resourceExternalId" bson:"resourceExternalId"`
	PayloadJson            string             `json:"payloadJson" bson:"payloadJson"`
	Status                 string             `json:"status" bson:"status"`
	AttemptCount           *int32             `json:"attemptCount,omitempty" bson:"attemptCount,omitempty"`
	NextAttemptAtISO       string             `json:"nextAttemptAtIso" bson:"nextAttemptAtIso"`
	LastError              string             `json:"lastError" bson:"lastError"`
	CreatedAtISO           string             `json:"createdAtIso" bson:"createdAtIso"`
	SentAtISO              string             `json:"sentAtIso" bson:"sentAtIso"`
	Protocol               string             `json:"protocol" bson:"protocol"`
	SubscriptionGeneration string             `json:"subscriptionGeneration" bson:"subscriptionGeneration"`
	DeleteAfter            *time.Time         `json:"deleteAfter,omitempty" bson:"deleteAfter,omitempty"`
}
