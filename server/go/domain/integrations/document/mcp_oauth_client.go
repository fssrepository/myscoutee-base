package document

import (
	"time"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
)

const MCPOAuthClientCollection = "mcpOAuthClients"

type MCPOAuthClient struct {
	ID           mongostore.MongoID `json:"id" bson:"_id"`
	Name         string             `json:"name" bson:"name"`
	RedirectURIs []string           `json:"redirectUris" bson:"redirectUris"`
	CreatedAt    *time.Time         `json:"createdAt,omitempty" bson:"createdAt,omitempty"`
	ExpiresAt    *time.Time         `json:"expiresAt,omitempty" bson:"expiresAt,omitempty"`
}
