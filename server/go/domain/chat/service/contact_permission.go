package service

import (
	"context"
	"errors"
	"math"
	"reflect"
	"slices"
	"strconv"
	"unicode/utf16"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

// Java compares and measures UTF-16 code units, even for supplementary characters.
func orderedPair(first, second string) (string, string) {
	if slices.Compare(utf16.Encode([]rune(first)), utf16.Encode([]rune(second))) > 0 {
		first, second = second, first
	}
	return first, second
}

func PairID(first, second string) string {
	first, second = orderedPair(first, second)
	return pairKey(first, second)
}

func pairKey(first, second string) string {
	return strconv.Itoa(util.Length(first)) + ":" + first + second
}

type Permissions struct{ DB *mongo.Database }

func (p Permissions) ForUser(ctx context.Context, user string) ([]document.ContactChatAccess, error) {
	return mongostore.Find[document.ContactChatAccess](ctx, p.DB.Collection(document.ContactChatAccessCollection), bson.M{"$or": bson.A{bson.M{"leftUserId": user}, bson.M{"rightUserId": user}}})
}

func (p Permissions) ByID(ctx context.Context, id string) (*document.ContactChatAccess, error) {
	return mongostore.One[document.ContactChatAccess](p.DB.Collection(document.ContactChatAccessCollection).FindOne(ctx, bson.M{"_id": mongostore.MongoID(id)}))
}

func (p Permissions) Approved(ctx context.Context, first, second string) (bool, error) {
	v, err := p.ByID(ctx, PairID(first, second))
	return v != nil && v.Status == "approved", err
}

var ErrConflict = errors.New("contact permission was modified concurrently")

func (p Permissions) Save(ctx context.Context, v api.Change) (*document.ContactChatAccess, error) {
	c := p.DB.Collection(document.ContactChatAccessCollection)
	var next int64
	if v.Version != nil {
		if *v.Version == math.MaxInt64 {
			return nil, ErrConflict
		}
		next = *v.Version + 1
	}
	doc := document.ContactChatAccess{Message: v.Message, GroupChatID: v.GroupChatID, ID: mongostore.MongoID(v.ID), LeftUserID: v.LeftUserID, RightUserID: v.RightUserID, RequestedBy: v.RequestedBy, Status: v.Status, RequestedAtISO: v.RequestedAtISO, DecidedAtISO: v.DecidedAtISO, Version: &next}
	var err error
	if v.Version == nil {
		_, err = c.InsertOne(ctx, doc)
	} else {
		var result *mongo.UpdateResult
		result, err = c.ReplaceOne(ctx, bson.M{"_id": doc.ID, "version": *v.Version}, doc)
		if err == nil && result.MatchedCount == 0 {
			err = ErrConflict
		}
	}
	if err == nil {
		return &doc, nil
	}
	if err != ErrConflict && !mongo.IsDuplicateKeyError(err) {
		return nil, err
	}
	saved, readErr := p.ByID(ctx, v.ID)
	if readErr != nil {
		return nil, readErr
	}
	if reflect.DeepEqual(saved, &doc) {
		return saved, nil
	}
	return nil, err
}
