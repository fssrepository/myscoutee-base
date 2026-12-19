package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const UserSessionActionCollection = "userSessionActions"

type UserSessionAction struct {
	ID          mongostore.MongoID `json:"id" bson:"_id"`
	SyncKey     string             `json:"syncKey" bson:"syncKey,omitempty"`
	UserID      string             `json:"userId" bson:"userId"`
	Action      string             `json:"action" bson:"action"`
	Metadata    string             `json:"metadata" bson:"metadata"`
	CreatedDate string             `json:"createdDate" bson:"createdDate"`
	CreatedUser string             `json:"createdUser" bson:"createdUser"`
	UpdatedDate string             `json:"updatedDate" bson:"updatedDate"`
	UpdatedUser string             `json:"updatedUser" bson:"updatedUser"`
}
