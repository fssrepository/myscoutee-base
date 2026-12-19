package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const HelpCenterGuideFieldCollection = "helpCenterGuideFields"

type HelpCenterGuideField struct {
	DocumentID mongostore.MongoID `json:"documentId" bson:"_id"`
	ID         string             `json:"id" bson:"id"`
	ScreenKey  string             `json:"screenKey" bson:"screenKey"`
	Group      string             `json:"group" bson:"group"`
	I18nKey    string             `json:"i18nKey" bson:"i18nKey"`
	Order      *int32             `json:"order,omitempty" bson:"order,omitempty"`
}
