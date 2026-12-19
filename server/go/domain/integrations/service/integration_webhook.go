package service

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"
	"unicode/utf16"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/repository"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type Webhooks struct {
	DB      *mongo.Database
	Product bool
}

var _ api.RoleAttentionEvents = Webhooks{}

func (w Webhooks) EnqueueRoleAttention(ctx context.Context, n api.RoleAttention) error {
	var name string
	switch n.EntityType {
	case "operator":
		name = OperatorAttention
	case "app-admin":
		name = AdminAttention
	default:
		return nil
	}
	if !slices.Contains((EventAudience{Product: w.Product}).Kinds(name), n.NotificationType) {
		return nil
	}
	for _, owner := range n.RecipientUserIDs {
		if err := w.EnqueueEvents(ctx, owner, name, n.EntityType, "node", bson.M{"kind": n.NotificationType}, &n.ID); err != nil {
			return err
		}
	}
	return nil
}

func eventData(name, id string, resource bson.M) bson.M {
	data := bson.M{"resourceId": id}
	switch name {
	case AdminAttention, OperatorAttention:
		data["kind"] = resource["kind"]
	case EventEncounters:
		data["revision"], data["total"] = resource["revision"], resource["total"]
	default:
		for _, key := range []string{"title", "status"} {
			data[key] = nil
			if value := resource[key]; value != nil {
				units := utf16.Encode([]rune(fmt.Sprint(value)))
				data[key] = string(utf16.Decode(units[:min(1000, len(units))]))
			}
		}
	}
	return data
}

func (w Webhooks) EnqueueEvents(ctx context.Context, owner, name, kind, id string, resource bson.M, key *string) error {
	now := time.Now()
	candidates, err := repository.Subscriptions(ctx, w.DB, owner, name, id, now)
	if err != nil || len(candidates) == 0 {
		return err
	}
	full, err := QueueFull(ctx, w.DB, owner, int64(len(candidates)))
	if err != nil {
		return err
	}
	if full {
		ids := make([]store.MongoID, len(candidates))
		for i, s := range candidates {
			ids[i] = s.ID
		}
		_, err = w.DB.Collection(document.MCPEventSubscriptionCollection).UpdateMany(ctx, bson.M{"_id": bson.M{"$in": ids}}, bson.M{"$set": bson.M{"truncated": true}, "$inc": bson.M{"version": 1}})
		return err
	}
	profile, err := loadProfile(ctx, w.DB, owner)
	if err != nil || profile == nil {
		return err
	}
	data := eventData(name, id, resource)
	timestamp := util.ISO(now)
	after := now.Add(7 * 24 * time.Hour)
	deliveries := w.DB.Collection(document.IntegrationWebhookDeliveryCollection)
	for _, s := range candidates {
		if profile.Access.Effective(s.TokenID, true) != dto.Full {
			continue
		}
		var eventID string
		if key != nil {
			eventID = "evt_" + hash(string(s.ID)+":"+s.Generation+":"+*key)
		} else {
			eventID = "evt_" + util.UUID()
		}
		payload, err := json.Marshal(bson.M{"eventId": eventID, "name": name, "timestamp": timestamp, "data": data, "cursor": nil})
		if err != nil {
			return err
		}
		row := document.IntegrationWebhookDelivery{ID: store.MongoID(eventID), SubscriptionID: string(s.ID), OwnerUserID: owner, EventType: name,
			ResourceType: kind, ResourceExternalID: id, Protocol: "mcp-events", SubscriptionGeneration: s.Generation, PayloadJson: string(payload),
			Status: "PENDING", AttemptCount: new(int32), CreatedAtISO: timestamp, NextAttemptAtISO: timestamp, DeleteAfter: &after}
		if _, err = deliveries.InsertOne(ctx, row); err != nil && !mongo.IsDuplicateKeyError(err) {
			return err
		}
	}
	return nil
}
