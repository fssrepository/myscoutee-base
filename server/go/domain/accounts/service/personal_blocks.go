package service

import (
	"context"
	"slices"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// PersonalBlockBetween checks the private lists of two loaded profiles.
func PersonalBlockBetween(a, b bson.M) bool {
	return slices.Contains(ProfileStrings(a["blockedUserIds"]), field(b, "userId")) ||
		slices.Contains(ProfileStrings(b["blockedUserIds"]), field(a, "userId"))
}

// VisiblePeerFilter is applied to user queries before projecting public fields or paging.
func VisiblePeerFilter(viewer bson.M, omit ...string) bson.M {
	filter := bson.M{"blockedUserIds": bson.M{"$ne": field(viewer, "userId")}}
	if excluded := append(ProfileStrings(viewer["blockedUserIds"]), omit...); len(excluded) > 0 {
		filter["userId"] = bson.M{"$nin": excluded}
	}
	return filter
}

// HiddenPeerIDs is for queries over memberships and other non-profile collections.
func HiddenPeerIDs(ctx context.Context, db *mongo.Database, viewer bson.M) ([]string, error) {
	var incoming []string
	if err := db.Collection("users").Distinct(ctx, "userId", bson.M{"blockedUserIds": field(viewer, "userId")}).Decode(&incoming); err != nil {
		return nil, err
	}
	return append(incoming, ProfileStrings(viewer["blockedUserIds"])...), nil
}
