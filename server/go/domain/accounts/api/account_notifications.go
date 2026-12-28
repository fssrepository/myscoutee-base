package api

import "context"

type Device struct {
	DeviceID string `json:"deviceId" bson:"deviceId"`
	Token    string `json:"token" bson:"token"`
	Enabled  bool   `json:"enabled" bson:"enabled"`
}

type Recipient struct {
	BlockedUserIDs      []string `json:"blockedUserIds,omitempty" bson:"blockedUserIds,omitempty"`
	UserID              string   `json:"userId" bson:"userId"`
	AccountUserID       string   `json:"accountUserId" bson:"accountUserId"`
	WorkspaceGroupID    string   `json:"workspaceGroupId" bson:"workspaceGroupId"`
	HasDeliveryLocation bool     `json:"hasDeliveryLocation" bson:"hasDeliveryLocation"`
	Devices             []Device `json:"devices" bson:"devices"`
}

type RoleRecipient struct {
	UserID   string `json:"userId" bson:"userId"`
	Email    string `json:"email" bson:"email"`
	Operator bool   `json:"operator" bson:"operator"`
}

type Sender struct {
	UserID    string `json:"userId" bson:"userId"`
	Name      string `json:"name" bson:"name"`
	AvatarURL string `json:"avatarUrl" bson:"avatarUrl"`
}

type TokenCleanup struct {
	RemovedTokens int32 `json:"removedTokens" bson:"removedTokens"`
	ChangedUsers  int32 `json:"changedUsers" bson:"changedUsers"`
}

type InboxAccounts interface {
	Senders(ctx context.Context, profileIds []string) ([]Sender, error)
	Muted(ctx context.Context, accountId string) (bool, error)
	SetMuted(ctx context.Context, accountId string, muted bool) error
	IncrementUnreadCounter(ctx context.Context, accountId string, delta int32) error
}

type RecipientSource interface {
	Recipients(ctx context.Context, profileIds []string) ([]Recipient, error)
}

type DeliveryAccounts interface {
	InboxAccounts
	RecipientSource
	RemoveInvalidPushTokens(ctx context.Context, accountIds []string, invalidTokens map[string]bool) (*TokenCleanup, error)
}

type AccountNotifications interface {
	DeliveryAccounts
	RoleRecipients(ctx context.Context, emails []string) ([]RoleRecipient, error)
	NotificationAccountID(ctx context.Context, profileId string) (string, error)
}
