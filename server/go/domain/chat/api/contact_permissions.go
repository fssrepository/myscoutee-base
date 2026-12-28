package api

// ContactBucket describes the viewer's access through this invitation.
func ContactBucket(status, requestedBy, viewer string) string {
	switch status {
	case "pending":
		if requestedBy != viewer {
			return "requests"
		}
		return "chats"
	case "approved":
		return "chats"
	}
	return ""
}

type Change struct {
	Message        string  `json:"message,omitempty" bson:"message,omitempty"`
	GroupChatID    string  `json:"groupChatId,omitempty" bson:"groupChatId,omitempty"`
	ID             string  `json:"id" bson:"id"`
	LeftUserID     string  `json:"leftUserId" bson:"leftUserId"`
	RightUserID    string  `json:"rightUserId" bson:"rightUserId"`
	RequestedBy    string  `json:"requestedBy" bson:"requestedBy"`
	Status         string  `json:"status" bson:"status"`
	RequestedAtISO string  `json:"requestedAtIso" bson:"requestedAtIso"`
	DecidedAtISO   *string `json:"decidedAtIso,omitempty" bson:"decidedAtIso,omitempty"`
	Version        *int64  `json:"version,omitempty" bson:"version,omitempty"`
}
