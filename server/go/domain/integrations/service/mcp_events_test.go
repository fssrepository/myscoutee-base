package service

import (
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"testing"
)

func TestMCPSubscription(t *testing.T) {
	c := &api.IntegrationClientIdentity{OwnerUserID: "alice", TokenID: "token-a", ClientID: "shared-chatgpt"}
	r := dto.Request{Name: EventChanged, Arguments: map[string]any{"resourceId": "event-a"}, Delivery: &dto.Delivery{Mode: "webhook", URL: "https://callback.example/chat-a"}}
	if _, err := validateEvent(r, true, false); err != nil {
		t.Fatal(err)
	}
	if _, err := validateEvent(r, true, true); err == nil {
		t.Fatal("subscription without a signing secret")
	}
	if _, err := validateEvent(r, false, false); err == nil {
		t.Fatal("product event in template")
	}
	if eventIdentity(c, r, "event-a") != "sub_v44H4oAOH8E99gpthPRCdNgEmXOuxK_9TPY1807aaz8" || eventIdentity(c, r, "🏃-á") != "sub_pjQMCGkGuvf2aUr_5UnpjGlCG9eVc2YTVlQqYhdIHP4" {
		t.Fatal("Java identity must count UTF-16 code units")
	}
	r.Delivery.Secret = "rotated"
	if eventIdentity(c, r, "event-a") != "sub_v44H4oAOH8E99gpthPRCdNgEmXOuxK_9TPY1807aaz8" {
		t.Fatal("key rotation changed identity")
	}
	c.OwnerUserID = "bob"
	if eventIdentity(c, r, "event-a") == "sub_v44H4oAOH8E99gpthPRCdNgEmXOuxK_9TPY1807aaz8" {
		t.Fatal("cross-account subscription")
	}
	empty := ""
	r.Cursor = &empty
	if _, err := validateEvent(r, true, false); err == nil {
		t.Fatal("cursor must be absent or null")
	}
}
