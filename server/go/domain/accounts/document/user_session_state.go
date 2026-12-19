package document

import "time"

type ActiveSession struct {
	SessionID            string     `json:"sessionId" bson:"sessionId"`
	ClientLabel          string     `json:"clientLabel" bson:"clientLabel"`
	Provider             string     `json:"provider" bson:"provider"`
	CreatedAtISO         string     `json:"createdAtIso" bson:"createdAtIso"`
	LastSeenAtISO        string     `json:"lastSeenAtIso" bson:"lastSeenAtIso"`
	MediaTokenHash       string     `json:"mediaTokenHash" bson:"mediaTokenHash"`
	AccessTokenHash      string     `json:"accessTokenHash" bson:"accessTokenHash"`
	AccessTokenExpiresAt *time.Time `json:"accessTokenExpiresAt,omitempty" bson:"accessTokenExpiresAt,omitempty"`
	EmailVerified        bool       `json:"emailVerified" bson:"emailVerified"`
}

const UserSessionStateCollection = "userSessionStates"

type UserSessionState struct {
	ID             string          `json:"id" bson:"_id"`
	UserID         string          `json:"userId" bson:"userId"`
	ActiveSessions []ActiveSession `json:"activeSessions" bson:"activeSessions"`
	CreatedDate    string          `json:"createdDate" bson:"createdDate"`
	UpdatedDate    string          `json:"updatedDate" bson:"updatedDate"`
}
