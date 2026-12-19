package config

import (
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
)

func TestIntegrationAdmin(t *testing.T) {
	if ActiveAdmin(bson.M{"userId": "regular", "admin": true}) || !ActiveAdmin(bson.M{"hostTier": "admin"}) || ActiveAdmin(bson.M{"hostTier": "admin", "status": "B"}) {
		t.Fatal("admin client requires active administrator profile")
	}
	c := Client{IntegrationClientIdentity: &api.IntegrationClientIdentity{AccessMode: dto.Write}}
	if c.PersonalRead() {
		t.Fatal("write-only credential")
	}
	c.AccessMode = dto.Read
	if !c.PersonalRead() {
		t.Fatal("personal reader")
	}
	c.Admin = true
	if c.PersonalRead() {
		t.Fatal("role credential used for personal content")
	}
}
