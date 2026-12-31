package config

import (
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
)

func TestRuleIndexMigrationNeverDropsBeforeReplacement(t *testing.T) {
	const name = "notification_rule_group_key"
	const prior = "notification_rule_config_rule_key"
	existing := mt.Rows("notificationRuleConfigs", bson.M{"name": name}, bson.M{"name": prior})
	for _, tc := range []struct {
		name    string
		replies []bson.D
		fail    bool
	}{
		{"cannot create", []bson.D{mt.Failure()}, true},
		{"cannot inspect", []bson.D{mt.Written(1), mt.Failure()}, true},
		{"already migrated", []bson.D{mt.Written(1), mt.Rows("notificationRuleConfigs", bson.M{"name": name})}, false},
		{"cannot retire", []bson.D{mt.Written(1), existing, mt.Failure()}, true},
		{"retire prior", []bson.D{mt.Written(1), existing, mt.Written(1)}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mt.New(t, tc.replies...)
			if err := EnsureRules(t.Context(), db.DB); (err != nil) != tc.fail || len(db.Commands) != len(tc.replies) {
				t.Fatal(err, len(db.Commands))
			}
			index := db.Commands[0].Lookup("indexes", "0").Document()
			if index.Lookup("name").StringValue() != name || !index.Lookup("unique").Boolean() || index.Lookup("key", "baseGroupId").AsInt64() != 1 || index.Lookup("key", "ruleKey").AsInt64() != 1 {
				t.Fatal(index)
			}
			if len(db.Commands) == 3 && db.Commands[2].Lookup("index").StringValue() != prior {
				t.Fatal("dropped wrong index")
			}
		})
	}
}
