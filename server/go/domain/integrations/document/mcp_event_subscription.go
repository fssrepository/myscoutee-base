package document

import (
	"time"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	platformdto "github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

const MCPEventSubscriptionCollection = "mcpEventSubscriptions"

type MCPEventSubscription struct {
	ID                  mongostore.MongoID           `json:"id" bson:"_id"`
	Version             *int64                       `json:"version,omitempty" bson:"version,omitempty"`
	OwnerUserID         string                       `json:"ownerUserId" bson:"ownerUserId"`
	TokenID             string                       `json:"tokenId" bson:"tokenId"`
	ClientID            string                       `json:"clientId" bson:"clientId"`
	GrantID             string                       `json:"grantId" bson:"grantId"`
	Name                string                       `json:"name" bson:"name"`
	ResourceID          string                       `json:"resourceId" bson:"resourceId"`
	CallbackURL         string                       `json:"callbackUrl" bson:"callbackUrl"`
	Generation          string                       `json:"generation" bson:"generation"`
	Enabled             bool                         `json:"enabled" bson:"enabled"`
	Truncated           bool                         `json:"truncated" bson:"truncated"`
	ExpiresAt           *time.Time                   `json:"expiresAt,omitempty" bson:"expiresAt,omitempty"`
	DeleteAfter         *time.Time                   `json:"deleteAfter,omitempty" bson:"deleteAfter,omitempty"`
	VerifiedUntil       *time.Time                   `json:"verifiedUntil,omitempty" bson:"verifiedUntil,omitempty"`
	SecretHash          string                       `json:"secretHash" bson:"secretHash"`
	Secret              *platformdto.EncryptedSecret `json:"secret,omitempty" bson:"secret,omitempty"`
	PreviousSecret      *platformdto.EncryptedSecret `json:"previousSecret,omitempty" bson:"previousSecret,omitempty"`
	PreviousSecretUntil *time.Time                   `json:"previousSecretUntil,omitempty" bson:"previousSecretUntil,omitempty"`
}
