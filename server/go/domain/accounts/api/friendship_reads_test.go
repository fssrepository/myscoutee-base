package api

import (
	"context"
	"errors"
	"testing"
)

type friendshipSource struct {
	reads, pairs int
	fail         error
}

func (s *friendshipSource) LoadFriendIDs(_ context.Context, viewer string) (map[string]bool, error) {
	s.reads++
	if s.fail != nil {
		return nil, s.fail
	}
	return map[string]bool{viewer + "-friend": true}, nil
}
func (s *friendshipSource) PairExists(_ context.Context, first, second string) (bool, error) {
	s.pairs++
	return first == second+"-friend", s.fail
}

func TestFriendshipCacheIsolatesViewersRealmsAndReturnedMaps(t *testing.T) {
	ctx := t.Context()
	cache := new(FriendshipCache)
	source := &friendshipSource{fail: errors.New("unavailable")}
	if _, err := cache.FriendIDs(ctx, source, true, "u"); !errors.Is(err, source.fail) {
		t.Fatal(err)
	}
	source.fail = nil
	for range 2 {
		ids, err := cache.FriendIDs(ctx, source, true, "u")
		if err != nil || !ids["u-friend"] || ids["other"] {
			t.Fatal(ids, err)
		}
		delete(ids, "u-friend")
		ids["other"] = true
	}
	if ok, err := cache.AreFriends(ctx, source, true, "u-friend", "u"); err != nil || !ok || source.reads != 2 {
		t.Fatal("failed reads must retry and successful reads must be reused", source, err)
	}
	for _, tc := range []struct {
		demo   bool
		viewer string
	}{{false, "u"}, {true, "v"}} {
		if ok, err := cache.AreFriends(ctx, source, tc.demo, tc.viewer+"-friend", tc.viewer); err != nil || !ok {
			t.Fatal(tc, err)
		}
	}
	if source.reads != 4 || source.pairs != 0 {
		t.Fatal(source)
	}
}

func TestFriendshipWithoutRequestCache(t *testing.T) {
	ctx := t.Context()
	var cache *FriendshipCache
	source := new(friendshipSource)
	if ids, err := cache.FriendIDs(ctx, source, false, " "); err != nil || len(ids) != 0 {
		t.Fatal(ids, err)
	}
	for _, pair := range [][2]string{{"u", "u"}, {" ", "u"}, {"u", " "}} {
		if ok, err := cache.AreFriends(ctx, source, false, pair[0], pair[1]); err != nil || ok {
			t.Fatal(pair, err)
		}
	}
	if ids, err := cache.FriendIDs(ctx, source, false, "u"); err != nil || !ids["u-friend"] {
		t.Fatal(ids, err)
	}
	if ok, err := cache.AreFriends(ctx, source, false, "u-friend", "u"); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if source.reads != 1 || source.pairs != 1 {
		t.Fatal(source)
	}
}
