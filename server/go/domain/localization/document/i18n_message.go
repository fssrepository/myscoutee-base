package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const I18nMessageCollection = "i18n_messages"

type I18nMessage struct {
	ID    mongostore.MongoID `json:"id" bson:"_id"`
	Key   string             `json:"key" bson:"key"`
	Lang  string             `json:"lang" bson:"lang"`
	Value string             `json:"value" bson:"value"`
}
