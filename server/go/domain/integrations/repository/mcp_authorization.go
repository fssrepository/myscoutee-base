package repository

import (
	"context"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
)

type Authorizations struct{ DB *mongo.Database }

func (a Authorizations) collection() *mongo.Collection {
	return a.DB.Collection(document.MCPAuthorizationCollection)
}

func (a Authorizations) Save(ctx context.Context, v document.MCPAuthorization) error {
	_, err := a.collection().InsertOne(ctx, v)
	return err
}

func active(q bson.M) bson.M {
	q["revoked"] = bson.M{"$ne": true}
	q["expiresAt"] = bson.M{"$gt": time.Now()}
	return q
}

func (a Authorizations) ActiveGrant(ctx context.Context, id, owner, client, resource string) (*document.MCPAuthorization, error) {
	return mongostore.One[document.MCPAuthorization](a.collection().FindOne(ctx, active(bson.M{"_id": mongostore.MongoID(id), "kind": "grant", "ownerUserId": owner, "clientId": client, "resource": resource})))
}

func (a Authorizations) ConsumeCode(ctx context.Context, hash, client, redirect, resource, challenge string) (*document.MCPAuthorization, error) {
	return mongostore.One[document.MCPAuthorization](a.collection().FindOneAndDelete(ctx, active(bson.M{"_id": mongostore.MongoID(hash), "kind": "code", "clientId": client, "redirectUri": redirect, "resource": resource, "challenge": challenge})))
}

func (a Authorizations) Access(ctx context.Context, hash, resource string) (*document.MCPAuthorization, error) {
	return mongostore.One[document.MCPAuthorization](a.collection().FindOne(ctx, active(bson.M{"kind": "grant", "accessHash": hash, "accessExpiresAt": bson.M{"$gt": time.Now()}, "resource": resource})))
}

func (a Authorizations) Rotate(ctx context.Context, hash, client, resource, access, refresh string) (*document.MCPAuthorization, error) {
	q := active(bson.M{"kind": "grant", "refreshHash": hash, "clientId": client, "resource": resource, "usedRefreshHashes.4095": bson.M{"$exists": false}})
	change := bson.M{"$set": bson.M{"accessHash": access, "refreshHash": refresh, "accessExpiresAt": time.Now().Add(time.Hour)}, "$addToSet": bson.M{"usedRefreshHashes": hash}}
	return mongostore.One[document.MCPAuthorization](a.collection().FindOneAndUpdate(ctx, q, change, options.FindOneAndUpdate().SetReturnDocument(options.After)))
}

func (a Authorizations) revoke(ctx context.Context, q bson.M) error {
	_, err := a.collection().UpdateMany(ctx, q, bson.M{"$set": bson.M{"revoked": true}})
	return err
}

func (a Authorizations) RevokeReplayedRefresh(ctx context.Context, hash, client string) error {
	return a.revoke(ctx, bson.M{"kind": "grant", "clientId": client, "usedRefreshHashes": hash})
}

func (a Authorizations) RevokeClient(ctx context.Context, client string) error {
	return a.revoke(ctx, bson.M{"$or": bson.A{bson.M{"tokenId": client}, bson.M{"clientId": client}}})
}
