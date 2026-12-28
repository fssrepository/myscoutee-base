package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const ChatAccessCollection = "chatAccess"

type ContactChatAccess struct {
	EventID        string             `json:"eventId,omitempty" bson:"eventId,omitempty"`
	ExpiresAtISO   string             `json:"-" bson:"expiresAtIso,omitempty"`
	Message        string             `json:"message,omitempty" bson:"message,omitempty"`
	GroupChatID    string             `json:"groupChatId,omitempty" bson:"groupChatId,omitempty"`
	ID             mongostore.MongoID `json:"id" bson:"_id"`
	LeftUserID     string             `json:"leftUserId" bson:"leftUserId"`
	RightUserID    string             `json:"rightUserId" bson:"rightUserId"`
	RequestedBy    string             `json:"requestedBy" bson:"requestedBy"`
	Status         string             `json:"status" bson:"status"`
	RequestedAtISO string             `json:"requestedAtIso" bson:"requestedAtIso"`
	DecidedAtISO   *string            `json:"decidedAtIso,omitempty" bson:"decidedAtIso,omitempty"`
	Version        *int64             `json:"version,omitempty" bson:"version,omitempty"`
}
