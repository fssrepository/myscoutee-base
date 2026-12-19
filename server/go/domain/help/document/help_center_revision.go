package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const HelpCenterRevisionCollection = "helpCenterRevisions"

type HelpCenterRevision struct {
	ID            mongostore.MongoID  `json:"id" bson:"_id"`
	BaseGroupID   string              `json:"baseGroupId" bson:"baseGroupId"`
	DocumentType  string              `json:"documentType" bson:"documentType"`
	Lang          string              `json:"lang" bson:"lang"`
	ContextKey    string              `json:"contextKey" bson:"contextKey"`
	IsSystem      bool                `json:"isSystem" bson:"isSystem"`
	LanguageLabel string              `json:"languageLabel" bson:"languageLabel"`
	Version       *int32              `json:"version,omitempty" bson:"version,omitempty"`
	Active        *bool               `json:"active,omitempty" bson:"active,omitempty"`
	Title         string              `json:"title" bson:"title"`
	Summary       string              `json:"summary" bson:"summary"`
	Description   string              `json:"description" bson:"description"`
	HeaderColor   string              `json:"headerColor" bson:"headerColor"`
	Presentation  string              `json:"presentation" bson:"presentation"`
	Sections      []HelpCenterSection `json:"sections" bson:"sections"`
	CreatedDate   string              `json:"createdDate" bson:"createdDate"`
	CreatedUser   string              `json:"createdUser" bson:"createdUser"`
	UpdatedDate   string              `json:"updatedDate" bson:"updatedDate"`
	UpdatedUser   string              `json:"updatedUser" bson:"updatedUser"`
}

type HelpCenterSection struct {
	ID          string   `json:"id" bson:"id"`
	BaseGroupID string   `json:"baseGroupId" bson:"baseGroupId"`
	Icon        string   `json:"icon" bson:"icon"`
	Title       string   `json:"title" bson:"title"`
	Blurb       string   `json:"blurb" bson:"blurb"`
	ContentHTML string   `json:"contentHtml" bson:"contentHtml"`
	ImageURLs   []string `json:"imageUrls" bson:"imageUrls"`
	PanelSpan   string   `json:"panelSpan" bson:"panelSpan"`
	Optional    *bool    `json:"optional,omitempty" bson:"optional,omitempty"`
	GuideStepID string   `json:"guideStepId" bson:"guideStepId"`
}
