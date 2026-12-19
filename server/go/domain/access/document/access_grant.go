package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const AccessGrantCollection = "accessGrants"

type AccessGrant struct {
	ID              mongostore.MongoID `json:"id" bson:"_id"`
	SyncKey         string             `json:"syncKey" bson:"syncKey,omitempty"`
	SubjectUserID   string             `json:"subjectUserId" bson:"subjectUserId"`
	ResourceType    string             `json:"resourceType" bson:"resourceType"`
	ResourceID      string             `json:"resourceId" bson:"resourceId"`
	Permission      string             `json:"permission" bson:"permission"`
	Effect          string             `json:"effect" bson:"effect"`
	ExpiresAtISO    string             `json:"expiresAtIso" bson:"expiresAtIso"`
	CreatedByUserID string             `json:"createdByUserId" bson:"createdByUserId"`
	CreatedDate     string             `json:"createdDate" bson:"createdDate"`
	UpdatedDate     string             `json:"updatedDate" bson:"updatedDate"`
	UpdatedUser     string             `json:"updatedUser" bson:"updatedUser"`
}
