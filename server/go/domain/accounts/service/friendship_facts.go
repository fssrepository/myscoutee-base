package service

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

type FriendshipFacts struct{ DB *mongo.Database }

// Java's String comparison and length both count UTF-16 code units.
func friendshipID(first, second string) string {
	a, b := utf16.Encode([]rune(first)), utf16.Encode([]rune(second))
	if slices.Compare(a, b) > 0 {
		return strconv.Itoa(len(b)) + ":" + second + first
	}
	return strconv.Itoa(len(a)) + ":" + first + second
}

func (f FriendshipFacts) PairExists(ctx context.Context, first, second string) (bool, error) {
	if strings.TrimSpace(first) == "" || strings.TrimSpace(second) == "" || first == second {
		return false, nil
	}
	err := f.DB.Collection(document.UserFriendshipCollection).FindOne(ctx, bson.M{"_id": friendshipID(first, second)}, options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
	if err == mongo.ErrNoDocuments {
		return false, nil
	}
	return err == nil, err
}

func (f FriendshipFacts) LoadFriendIDs(ctx context.Context, viewer string) (map[string]bool, error) {
	ids := map[string]bool{}
	if strings.TrimSpace(viewer) == "" {
		return ids, nil
	}
	rows, err := repository.RelevantFriendships(ctx, f.DB, []string{viewer})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if row.LeftUserID == viewer {
			ids[row.RightUserID] = true
		} else if row.RightUserID == viewer {
			ids[row.LeftUserID] = true
		}
	}
	delete(ids, viewer)
	delete(ids, "")
	return ids, nil
}
