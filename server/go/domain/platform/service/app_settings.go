package service

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/document"
)

type Settings struct {
	db       *mongo.Database
	mu       sync.Mutex
	snapshot atomic.Pointer[document.AppSettings]
}

func NewSettings(ctx context.Context, db *mongo.Database, changes *mongoconfig.Changes) *Settings {
	s := &Settings{db: db}
	s.snapshot.Store(&document.AppSettings{AdminEmails: []string{}})
	_ = s.Refresh(ctx)
	if changes != nil {
		changes.Watch(mongoconfig.Subscription{Name: "appSettings", Collections: []string{document.AppSettingsCollection}, Run: s.refreshOnChange})
	}
	return s
}

func (s *Settings) refreshOnChange(ctx context.Context) (time.Time, error) {
	return time.Time{}, s.Refresh(ctx)
}

func normalizedEmails(emails []string) []string {
	values := make([]string, len(emails))
	for i, s := range emails {
		values[i] = normalizeEmail(s)
	}
	return util.DistinctIDs(values)
}

func (s *Settings) Refresh(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	enabled := true
	v := document.AppSettings{AdminAccessEnabled: &enabled}
	err := s.db.Collection(document.AppSettingsCollection).FindOne(ctx, bson.M{"settingsKey": "global"}).Decode(&v)
	if err != nil && !errors.Is(err, mongo.ErrNoDocuments) {
		return err
	}
	v.AdminEmails = normalizedEmails(v.AdminEmails)
	s.snapshot.Store(&v)
	return nil
}

func (s *Settings) IsAdminEmail(email string) bool {
	v := s.snapshot.Load()
	return v.AdminAccessEnabled != nil && *v.AdminAccessEnabled && slices.Contains(v.AdminEmails, normalizeEmail(email))
}

func (s *Settings) AdminEmails() []string { return slices.Clone(s.snapshot.Load().AdminEmails) }
func (s *Settings) UpdateAdminEmails(ctx context.Context, emails []string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var v document.AppSettings
	change := bson.M{"$set": bson.M{"adminAccessEnabled": true, "adminEmails": normalizedEmails(emails), "updatedDate": util.ISO(time.Now())}}
	err := s.db.Collection(document.AppSettingsCollection).FindOneAndUpdate(ctx, bson.M{"settingsKey": "global"}, change, options.FindOneAndUpdate().SetReturnDocument(options.After)).Decode(&v)
	if err == mongo.ErrNoDocuments {
		return nil, errors.New("application settings seed is missing")
	}
	if err != nil {
		return nil, err
	}
	s.snapshot.Store(&v)
	return slices.Clone(v.AdminEmails), nil
}

func normalizeEmail(s string) string { return strings.ToLower(strings.TrimSpace(s)) }
func (s *Settings) AdminEmailsAmong(emails []string) []string {
	out := []string{}
	seen := make(map[string]bool)
	for _, e := range emails {
		if !seen[e] && s.IsAdminEmail(e) {
			out = append(out, e)
			seen[e] = true
		}
	}
	return out
}
