package service

import "testing"

func TestBundleNegotiationAndVersion(t *testing.T) {
	c := catalog{}
	for _, l := range []string{"en", "hu", "de"} {
		c[l] = Bundle{l, "2.0.1", map[string]string{"greeting": l}}
	}
	cache := &Cache{}
	cache.snapshot.Store(&c)
	if b := cache.Bundle("HU-hu", "de", "1.0.1"); b.Lang != "hu" || b.Data["greeting"] != "hu" {
		t.Fatal(b)
	}
	if b := cache.Bundle("fr", "en;q=0.1, de-DE;q=0.9, hu;q=0.9", " 2.0.1 "); b.Lang != "de" || b.Data != nil {
		t.Fatal(b)
	}
	if b := cache.Bundle("de", "", ""); b.Data == nil {
		t.Fatal("cache mutated on version match")
	}
}
