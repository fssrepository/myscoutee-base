package security

type AccessPolicyContext struct {
	ActorUserID   string `json:"actorUserId" bson:"actorUserId"`
	SubjectUserID string `json:"subjectUserId" bson:"subjectUserId"`
	Permission    string `json:"permission" bson:"permission"`
	ResourceType  string `json:"resourceType" bson:"resourceType"`
	ResourceID    string `json:"resourceId" bson:"resourceId"`
}
