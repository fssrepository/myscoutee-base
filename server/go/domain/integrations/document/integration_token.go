package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const IntegrationTokenCollection = "integrationTokens"

type IntegrationToken struct {
	ID                  mongostore.MongoID `json:"id" bson:"_id"`
	OwnerUserID         string             `json:"ownerUserId" bson:"ownerUserId"`
	Name                string             `json:"name" bson:"name"`
	Scope               string             `json:"scope" bson:"scope"`
	RedirectURI         string             `json:"redirectUri" bson:"redirectUri,omitempty"`
	OauthClientID       string             `json:"oauthClientId" bson:"oauthClientId,omitempty"`
	TokenHash           string             `json:"tokenHash" bson:"tokenHash"`
	TokenPrefix         string             `json:"tokenPrefix" bson:"tokenPrefix"`
	CreatedAtISO        string             `json:"createdAtIso" bson:"createdAtIso"`
	ExpiresAtISO        string             `json:"expiresAtIso" bson:"expiresAtIso"`
	RevokedAtISO        string             `json:"revokedAtIso" bson:"revokedAtIso,omitempty"`
	ClaimedClientIDHash string             `json:"claimedClientIdHash" bson:"claimedClientIdHash,omitempty"`
	ClaimedAtISO        string             `json:"claimedAtIso" bson:"claimedAtIso,omitempty"`
	ClaimedAddress      string             `json:"claimedAddress" bson:"claimedAddress,omitempty"`
	LastUsedAtISO       string             `json:"lastUsedAtIso" bson:"lastUsedAtIso,omitempty"`
}
