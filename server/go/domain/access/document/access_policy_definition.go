package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const AccessPolicyDefinitionCollection = "accessPolicyDefinitions"

type AccessPolicyDefinition struct {
	ID           mongostore.MongoID `json:"id" bson:"_id"`
	SyncKey      string             `json:"syncKey" bson:"syncKey,omitempty"`
	PolicyKey    string             `json:"policyKey" bson:"policyKey"`
	Permission   string             `json:"permission" bson:"permission"`
	ResourceType string             `json:"resourceType" bson:"resourceType"`
	Required     []string           `json:"required" bson:"required"`
	AnyOf        []string           `json:"anyOf" bson:"anyOf"`
	Status       string             `json:"status" bson:"status"`
	Description  string             `json:"description" bson:"description"`
	CreatedDate  string             `json:"createdDate" bson:"createdDate"`
	UpdatedDate  string             `json:"updatedDate" bson:"updatedDate"`
	UpdatedUser  string             `json:"updatedUser" bson:"updatedUser"`
}
