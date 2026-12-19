package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const I18nBundleCollection = "i18n_bundles"

type I18nBundle struct {
	ID        mongostore.MongoID `json:"id" bson:"_id"`
	Lang      string             `json:"lang" bson:"lang"`
	Version   string             `json:"version" bson:"version"`
	UpdatedAt *int64             `json:"updatedAt,omitempty" bson:"updatedAt,omitempty"`
}
