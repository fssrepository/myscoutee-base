package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const ContactChatAccessCollection = "contactChatAccess"

type ContactChatAccess struct {
	ID             mongostore.MongoID `json:"id" bson:"_id"`
	LeftUserID     string             `json:"leftUserId" bson:"leftUserId"`
	RightUserID    string             `json:"rightUserId" bson:"rightUserId"`
	RequestedBy    string             `json:"requestedBy" bson:"requestedBy"`
	Status         string             `json:"status" bson:"status"`
	RequestedAtISO string             `json:"requestedAtIso" bson:"requestedAtIso"`
	DecidedAtISO   *string            `json:"decidedAtIso,omitempty" bson:"decidedAtIso,omitempty"`
	Version        *int64             `json:"version,omitempty" bson:"version,omitempty"`
}
