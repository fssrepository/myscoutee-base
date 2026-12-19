package document

import (
	"time"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
)

const MCPAuthorizationCollection = "mcpAuthorizations"

type MCPAuthorization struct {
	ID                mongostore.MongoID `json:"id" bson:"_id"`
	Kind              string             `json:"kind" bson:"kind"`
	ClientID          string             `json:"clientId" bson:"clientId"`
	TokenID           string             `json:"tokenId" bson:"tokenId"`
	OwnerUserID       string             `json:"ownerUserId" bson:"ownerUserId"`
	Resource          string             `json:"resource" bson:"resource"`
	RedirectURI       string             `json:"redirectUri" bson:"redirectUri"`
	Challenge         string             `json:"challenge" bson:"challenge"`
	AccessHash        string             `json:"accessHash" bson:"accessHash"`
	RefreshHash       string             `json:"refreshHash" bson:"refreshHash"`
	UsedRefreshHashes []string           `json:"usedRefreshHashes" bson:"usedRefreshHashes"`
	AccessExpiresAt   *time.Time         `json:"accessExpiresAt,omitempty" bson:"accessExpiresAt,omitempty"`
	ExpiresAt         *time.Time         `json:"expiresAt,omitempty" bson:"expiresAt,omitempty"`
	Revoked           bool               `json:"revoked" bson:"revoked"`
}
