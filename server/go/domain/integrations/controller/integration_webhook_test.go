package controller

import (
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
)

func TestIntegrationDelivery(t *testing.T) {
	now := time.Unix(100, 0)
	expires := now.Add(time.Hour)
	row := webhookRow{OwnerUserID: "alice", SubscriptionGeneration: "first", EventType: service.OperatorAttention, ResourceExternalID: "node"}
	sub := document.MCPEventSubscription{OwnerUserID: "alice", Enabled: true, Generation: "first", Name: service.OperatorAttention, ResourceID: "node", ExpiresAt: &expires}
	if !service.MatchingSubscription(&sub, &row, now) {
		t.Fatal("valid delivery skipped")
	}
	sub.Generation = "second"
	if service.MatchingSubscription(&sub, &row, now) {
		t.Fatal("delivery survived re-subscription")
	}
	for i, delay := range []time.Duration{5 * time.Second, 30 * time.Second} {
		result := deliveryResult(429, nil, i, false, false, false, true, now)
		if result.Status != "RETRY" || result.NextAttemptAtISO != util.ISO(now.Add(delay)) {
			t.Fatal("template retry deadline")
		}
	}
	if deliveryResult(410, nil, 0, false, false, false, true, now).Status != "FAILED" || deliveryResult(503, nil, 2, false, false, false, true, now).Status != "FAILED" {
		t.Fatal("terminal response was retried")
	}
	if result := deliveryResult(0, service.ErrThrottled, 1, false, true, true, true, now); *result.AttemptCount != 1 || result.LastError != "retry_worker_throttled" {
		t.Fatal("local throttle consumed a retry")
	}
}
