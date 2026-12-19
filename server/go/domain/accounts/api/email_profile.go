package api

type EmailProfile struct {
	ID               string          `json:"id" bson:"id"`
	UserID           string          `json:"userId" bson:"userId"`
	WorkspaceGroupID string          `json:"workspaceGroupId" bson:"workspaceGroupId"`
	Status           string          `json:"status" bson:"status"`
	ProfileStatus    string          `json:"profileStatus" bson:"profileStatus"`
	Name             string          `json:"name" bson:"name"`
	Email            string          `json:"email" bson:"email"`
	City             string          `json:"city" bson:"city"`
	PartitionKey     string          `json:"partitionKey" bson:"partitionKey"`
	Completion       *int32          `json:"completion" bson:"completion"`
	Activities       *ActivityCounts `json:"activities" bson:"activities"`
	Devices          []EmailDevice   `json:"devices" bson:"devices"`
}

type ActivityCounts struct {
	Events  *int32 `json:"events" bson:"events"`
	Hosting *int32 `json:"hosting" bson:"hosting"`
}

type EmailDevice struct {
	LastSeenAtISO        string `json:"lastSeenAtIso" bson:"lastSeenAtIso"`
	LastRegisteredAtISO  string `json:"lastRegisteredAtIso" bson:"lastRegisteredAtIso"`
	NotificationsEnabled *bool  `json:"notificationsEnabled" bson:"notificationsEnabled"`
	HasPushToken         bool   `json:"hasPushToken" bson:"hasPushToken"`
}
