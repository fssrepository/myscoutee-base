package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const AppSettingsCollection = "appSettings"

type AppSettings struct {
	ID                 mongostore.MongoID `json:"id" bson:"_id"`
	SettingsKey        string             `json:"settingsKey" bson:"settingsKey"`
	AdminAccessEnabled *bool              `json:"adminAccessEnabled,omitempty" bson:"adminAccessEnabled,omitempty"`
	AdminEmails        []string           `json:"adminEmails" bson:"adminEmails"`
	CreatedDate        string             `json:"createdDate" bson:"createdDate"`
	UpdatedDate        string             `json:"updatedDate" bson:"updatedDate"`
}
