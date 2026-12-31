package service

import (
	"cmp"
	"context"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
)

type Bundle struct {
	Lang    string            `json:"lang"`
	Version string            `json:"version"`
	Data    map[string]string `json:"data"`
}

type catalog map[string]Bundle
type Cache struct {
	snapshot atomic.Pointer[catalog]
	fetch    func(context.Context, string, string, string) (Bundle, error)
}

// A consumer retains only the last selected language and its English fallback.
// Each operation revalidates the version with the catalog owner.
func Consumer(fetch func(context.Context, string, string, string) (Bundle, error)) *Cache {
	cache := &Cache{fetch: fetch}
	cache.snapshot.Store(&catalog{})
	return cache
}

func (cache *Cache) Resolve(ctx context.Context, accept string) (*Cache, error) {
	if cache.fetch == nil {
		return cache, nil
	}
	previous := *cache.snapshot.Load()
	next := catalog{}
	for _, header := range []string{accept, "en"} {
		lang := previous.selectLanguage("", header)
		b, err := cache.fetch(ctx, "", header, previous[lang].Version)
		if err != nil {
			return nil, err
		}
		if b.Data == nil && b.Lang != lang {
			b, err = cache.fetch(ctx, "", header, "")
			if err != nil {
				return nil, err
			}
		}
		if b.Data == nil && previous[b.Lang].Version == b.Version {
			b = previous[b.Lang]
		}
		next[b.Lang] = b
		if b.Lang == "en" {
			break
		}
	}
	cache.snapshot.Store(&next)
	selected := &Cache{}
	selected.snapshot.Store(&next)
	return selected, nil
}

// Optional UI text may be absent. Never read a different service's database.
func (cache *Cache) Messages(ctx context.Context, accept string) *Cache {
	selected, err := cache.Resolve(ctx, accept)
	if err != nil {
		return Consumer(nil)
	}
	return selected
}

func language(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	if i := strings.IndexAny(raw, ",;-"); i >= 0 {
		raw = raw[:i]
	}
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' {
			return r
		}
		return -1
	}, raw)
}

func (c catalog) selectLanguage(requested, accept string) string {
	if l := language(requested); l == "en" || c[l].Lang != "" {
		return l
	}
	type preference struct {
		lang   string
		weight float64
	}
	var prefs []preference
	for _, part := range strings.Split(accept, ",") {
		tokens := strings.Split(part, ";")
		weight := 1.0
		for _, token := range tokens[1:] {
			if s, ok := strings.CutPrefix(strings.TrimSpace(token), "q="); ok {
				v, err := strconv.ParseFloat(s, 64)
				if err != nil {
					v = 1
				}
				weight = v
			}
		}
		prefs = append(prefs, preference{language(tokens[0]), weight})
	}
	slices.SortStableFunc(prefs, func(a, b preference) int { return cmp.Compare(b.weight, a.weight) })
	for _, p := range prefs {
		if p.lang == "en" || c[p.lang].Lang != "" {
			return p.lang
		}
	}
	return "en"
}

func (cache *Cache) Bundle(requested, accept, version string) Bundle {
	c := *cache.snapshot.Load()
	b, ok := c[c.selectLanguage(requested, accept)]
	if !ok {
		return Bundle{Lang: "en", Version: "0"}
	}
	if strings.TrimSpace(version) == b.Version {
		b.Data = nil
	}
	return b
}

func (cache *Cache) refresh(ctx context.Context, db *mongo.Database) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	versions, err := db.Collection("i18n_bundles").Find(ctx, bson.D{})
	if err != nil {
		return err
	}
	defer versions.Close(ctx)
	next := catalog{}
	for versions.Next(ctx) {
		var row struct{ Lang, Version string }
		if err := versions.Decode(&row); err != nil {
			return err
		}
		if lang := language(row.Lang); lang != "" {
			next[lang] = Bundle{lang, cmp.Or(strings.TrimSpace(row.Version), "0"), map[string]string{}}
		}
	}
	if err := versions.Err(); err != nil {
		return err
	}
	messages, err := db.Collection("i18n_messages").Find(ctx, bson.D{}, options.Find().SetBatchSize(1024))
	if err != nil {
		return err
	}
	defer messages.Close(ctx)
	for messages.Next(ctx) {
		var row struct{ Lang, Key, Value string }
		if err := messages.Decode(&row); err != nil {
			return err
		}
		data := next[language(row.Lang)].Data
		key := strings.TrimSpace(row.Key)
		if _, ok := data[key]; data != nil && key != "" && !ok {
			data[key] = row.Value
		}
	}
	if err := messages.Err(); err != nil {
		return err
	}
	cache.snapshot.Store(&next)
	return nil
}

func (cache *Cache) Message(lang, key string) (string, bool) {
	return cache.snapshot.Load().message(language(lang), key)
}

func (c catalog) message(lang, key string) (string, bool) {
	value, ok := c[lang].Data[key]
	if !ok {
		value, ok = c["en"].Data[key]
	}
	return value, ok
}

// RequestMessage resolves an HTTP response message in the current database's
// in-memory catalog. A missing translation lets the client use its own fallback.
func (cache *Cache) RequestMessage(accept, key string) *string {
	c := *cache.snapshot.Load()
	value, _ := c.message(c.selectLanguage("", accept), key)
	if value == "" {
		return nil
	}
	return &value
}

func Start(ctx context.Context, db *mongo.Database, changes *mongoconfig.Changes) (*Cache, error) {
	cache := &Cache{}
	if err := cache.refresh(ctx, db); err != nil {
		return nil, err
	}
	if changes != nil {
		changes.Watch(cache.subscription(db))
	}
	return cache, nil
}

func (cache *Cache) subscription(db *mongo.Database) mongoconfig.Subscription {
	return mongoconfig.Subscription{Name: "translations", Collections: []string{"i18n_bundles", "i18n_messages"}, Run: func(ctx context.Context) (time.Time, error) { return time.Time{}, cache.refresh(ctx, db) }}
}
