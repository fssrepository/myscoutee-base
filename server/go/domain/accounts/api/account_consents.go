package api

type Consent struct {
	ID                         string   `json:"id" bson:"id"`
	UserID                     string   `json:"userId" bson:"userId"`
	RevisionID                 string   `json:"revisionId" bson:"revisionId"`
	RevisionVersion            *int32   `json:"revisionVersion,omitempty" bson:"revisionVersion,omitempty"`
	ApprovedOptionalSectionIDs []string `json:"approvedOptionalSectionIds" bson:"approvedOptionalSectionIds"`
	AcceptedAtISO              string   `json:"acceptedAtIso" bson:"acceptedAtIso"`
	UpdatedAtISO               string   `json:"updatedAtIso" bson:"updatedAtIso"`
	Source                     string   `json:"source" bson:"source"`
}
