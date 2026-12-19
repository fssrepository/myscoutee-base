package service

import (
	"context"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
)

type Consents struct{ DB *mongo.Database }

func snapshot(value *document.PrivacyConsent, err error) (*api.Consent, error) {
	if value == nil || err != nil {
		return nil, err
	}
	return &api.Consent{ID: string(value.ID), UserID: value.UserID, RevisionID: value.RevisionID, RevisionVersion: value.RevisionVersion, ApprovedOptionalSectionIDs: append([]string{}, value.ApprovedOptionalSectionIDs...), AcceptedAtISO: value.AcceptedAtISO, UpdatedAtISO: value.UpdatedAtISO, Source: value.Source}, nil
}

func (c Consents) Latest(ctx context.Context, user string) (*api.Consent, error) {
	return snapshot(mongostore.One[document.PrivacyConsent](c.DB.Collection(document.PrivacyConsentCollection).FindOne(ctx, bson.M{"userId": user}, options.FindOne().SetSort(bson.M{"updatedAtIso": -1}))))
}

func (c Consents) find(ctx context.Context, user, revision string) (*document.PrivacyConsent, error) {
	return mongostore.One[document.PrivacyConsent](c.DB.Collection(document.PrivacyConsentCollection).FindOne(ctx, bson.M{"userId": user, "revisionId": revision}))
}

func (c Consents) ForRevisionOrLatest(ctx context.Context, user, revision string) (*api.Consent, error) {
	value, err := c.find(ctx, user, revision)
	if err == nil && value == nil {
		return c.Latest(ctx, user)
	}
	return snapshot(value, err)
}

func (c Consents) Record(ctx context.Context, user, revision string, version int32, optional []string, source string) (*api.Consent, error) {
	now := util.ISO(time.Now())
	v, err := c.find(ctx, user, revision)
	if err != nil {
		return nil, err
	}
	if v == nil {
		v = &document.PrivacyConsent{}
	}
	if strings.TrimSpace(string(v.ID)) == "" {
		v.ID = mongostore.MongoID(bson.NewObjectID().Hex())
	}
	var current int32
	if v.RevisionVersion != nil {
		current = *v.RevisionVersion
	}
	if strings.TrimSpace(v.AcceptedAtISO) == "" || current < version {
		v.AcceptedAtISO = now
	}
	v.UserID = user
	v.RevisionID = revision
	v.RevisionVersion = &version
	v.ApprovedOptionalSectionIDs = append([]string{}, optional...)
	v.Source = source
	v.UpdatedAtISO = now
	_, err = c.DB.Collection(document.PrivacyConsentCollection).ReplaceOne(ctx, bson.M{"_id": v.ID}, v, options.Replace().SetUpsert(true))
	return snapshot(v, err)
}
