package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const PrivacyConsentCollection = "privacyConsents"

type PrivacyConsent struct {
	ID                         mongostore.MongoID `json:"id" bson:"_id"`
	UserID                     string             `json:"userId" bson:"userId"`
	RevisionID                 string             `json:"revisionId" bson:"revisionId"`
	RevisionVersion            *int32             `json:"revisionVersion,omitempty" bson:"revisionVersion,omitempty"`
	ApprovedOptionalSectionIDs []string           `json:"approvedOptionalSectionIds" bson:"approvedOptionalSectionIds"`
	AcceptedAtISO              string             `json:"acceptedAtIso" bson:"acceptedAtIso"`
	UpdatedAtISO               string             `json:"updatedAtIso" bson:"updatedAtIso"`
	Source                     string             `json:"source" bson:"source"`
}
