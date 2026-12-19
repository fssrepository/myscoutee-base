package api

import "context"

type Change struct {
	OwnerUserID string `json:"ownerUserId" bson:"ownerUserId"`
	Context     string `json:"context" bson:"context"`
	Delta       int32  `json:"delta" bson:"delta"`
}

type ChatCounters interface {
	Increment(ctx context.Context, changes []Change) error
}
