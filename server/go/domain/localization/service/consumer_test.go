package service

import (
	"context"
	"errors"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
)

func TestConsumerReloadsUnknownLanguageOnVersionCollision(t *testing.T) {
	for _, fail := range []bool{false, true} {
		calls := 0
		cached := Consumer(func(_ context.Context, lang, accept, version string) (Bundle, error) {
			calls++
			if lang != "" {
				t.Error(lang)
			}
			if accept == "en" {
				return Bundle{"en", "1", map[string]string{"label": "English"}}, nil
			}
			if version == "1" {
				return Bundle{"hu", "1", nil}, nil
			}
			if fail {
				return Bundle{}, errors.New("unavailable")
			}
			return Bundle{"hu", "1", map[string]string{"label": "Magyar"}}, nil
		})
		if _, err := cached.Resolve(t.Context(), "en"); err != nil {
			t.Fatal(err)
		}
		got := cached.Messages(t.Context(), "hu")
		if fail {
			if got.RequestMessage("hu", "label") != nil || calls != 3 {
				t.Fatal("unavailable language", calls)
			}
			if b := cached.Bundle("en", "", ""); b.Data["label"] != "English" {
				t.Fatal("failed refresh damaged previous snapshot")
			}
		} else if label := got.RequestMessage("hu", "label"); label == nil || *label != "Magyar" || calls != 4 {
			t.Fatal(label, calls)
		}
	}
	if b := Consumer(nil).Bundle("!?", "hu;q=bad,en;q=0.1", ""); b.Lang != "en" || b.Version != "0" || b.Data != nil {
		t.Fatal(b)
	}
}

func TestRefreshRejectsIncompleteCursors(t *testing.T) {
	for _, name := range []string{"i18n_bundles", "i18n_messages"} {
		replies := []bson.D{}
		if name == "i18n_messages" {
			replies = append(replies, mt.Rows("i18n_bundles"))
		}
		replies = append(replies, bson.D{{Key: "ok", Value: 1}, {Key: "cursor", Value: bson.M{"ns": "test." + name, "id": int64(1), "firstBatch": bson.A{}}}}, mt.Failure())
		f := mt.New(t, replies...)
		c := Consumer(nil)
		previous := c.snapshot.Load()
		if next, err := c.subscription(f.DB).Run(t.Context()); err == nil || !next.IsZero() || c.snapshot.Load() != previous {
			t.Fatal(next, err)
		}
	}
	if language("a{b") != "ab" || (catalog{}).selectLanguage("", "en;abc") != "en" {
		t.Fatal("language tags")
	}
	c := Consumer(func(context.Context, string, string, string) (Bundle, error) {
		return Bundle{Lang: "en", Version: "new"}, nil
	})
	if b, err := c.Resolve(t.Context(), "en"); err != nil || b.Bundle("en", "", "").Version != "new" {
		t.Fatal(b, err)
	}
}
