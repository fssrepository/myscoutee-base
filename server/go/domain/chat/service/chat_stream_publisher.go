package service

import (
	"context"
	"encoding/json"
	"log"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

const chatStream = "activities:chat:messages"

func (c Chats) publish(ctx context.Context, event bson.M) {
	raw, err := json.Marshal(event)
	if err == nil {
		err = c.Redis.AppendSessionPayload(ctx, chatStream, string(raw), c.Demo)
	}
	if err == nil {
		err = c.Redis.TrimByAge(ctx, chatStream, 30*24*time.Hour)
	}
	if err != nil {
		log.Printf("Unable to publish chat stream event for chat %s.", event["chatId"])
	}
}
