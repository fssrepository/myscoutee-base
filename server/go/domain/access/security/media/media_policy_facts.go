package media

import (
	"context"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
)

// A resource owner may reject the reference, grant access, or leave it to the chat lookup.
type Resources func(context.Context, *mongo.Database, bson.M, []string) (matched, allowed bool, err error)

func Visible(ctx context.Context, db *mongo.Database, visibility, owner, viewer string) (bool, error) {
	if viewer == owner {
		return true, nil
	}
	switch strings.ToLower(strings.TrimSpace(visibility)) {
	case "", "public":
		return true, nil
	case "friends only":
		if owner == "" || viewer == "" {
			return false, nil
		}
		row, err := store.One[bson.M](db.Collection("userFriendships").FindOne(ctx, bson.M{"_id": service.PairID(owner, viewer)}))
		return row != nil, err
	}
	return false, nil
}

func VariantURLs(key string) []string {
	keys := []string{key}
	if strings.HasPrefix(strings.TrimPrefix(key, "private/"), "images/") {
		prefix := key[:strings.LastIndexByte(key, '/')+1]
		for _, name := range []string{"original", "small.webp", "medium.webp", "large.webp"} {
			keys = append(keys, prefix+name)
		}
	}
	var urls []string
	for _, k := range keys {
		encoded := api.EncodedKey(k)
		for _, prefix := range []string{"/api/media/private?key=", "/media/private?key=", "/media/public?key=", "/api/media/public?key="} {
			urls = append(urls, prefix+encoded)
		}
	}
	return urls
}

func CanRead(ctx context.Context, c service.Chats, key string, resources Resources) (bool, error) {
	viewer := mapper.Text(c.Profile, "userId")
	if viewer == "" || !api.ValidKey(key) {
		return false, nil
	}
	if api.PublicKey(key) {
		return true, nil
	}
	parts := strings.Split(strings.TrimPrefix(key, "private/"), "/")
	if len(parts) < 4 || (parts[0] != "images" && parts[0] != "documents" && parts[0] != "audio") {
		return false, nil
	}
	owner, entity := parts[1], parts[2]
	if api.StorageSegment(viewer) == owner {
		return true, nil
	}
	if parts[0] == "images" && (owner == entity || entity == "profile-onboarding") {
		u, err := store.One[bson.M](c.DB.Collection("users").FindOne(ctx, bson.M{"userId": owner}))
		if err != nil || u == nil {
			return false, err
		}
		status := mapper.Text(*u, "profileStatus")
		if status == "" {
			return false, nil
		}
		return Visible(ctx, c.DB, status, owner, viewer)
	}
	urls := VariantURLs(key)
	if resources != nil {
		if matched, ok, err := resources(ctx, c.DB, c.Profile, urls); err != nil || matched {
			return ok, err
		}
	}
	refs, err := service.MediaVisibility(ctx, c.DB, urls)
	if err != nil {
		return false, err
	}
	for _, ref := range refs {
		if strings.TrimSpace(ref.DeletedAtISO) != "" {
			continue
		}
		if _, status := c.Require(ctx, ref.ChatID); status == 200 {
			return true, nil
		} else if status == 503 {
			return false, mongo.ErrNoDocuments
		}
	}
	return false, nil
}
