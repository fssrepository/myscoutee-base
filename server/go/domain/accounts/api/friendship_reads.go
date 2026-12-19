package api

import (
	"context"
	"maps"
	"strings"
	"sync"
)

type FriendshipReads interface {
	PairExists(ctx context.Context, first, second string) (bool, error)
	LoadFriendIDs(ctx context.Context, viewer string) (map[string]bool, error)
}

// A request owns its cache. A caller outside a request leaves it nil.
type FriendshipCache struct {
	mu       sync.Mutex
	byViewer map[friendViewer]map[string]bool
}

type friendViewer struct {
	demo   bool
	viewer string
}

func (c *FriendshipCache) FriendIDs(ctx context.Context, source FriendshipReads, demo bool, viewer string) (map[string]bool, error) {
	if strings.TrimSpace(viewer) == "" {
		return map[string]bool{}, nil
	}
	if c == nil {
		return source.LoadFriendIDs(ctx, viewer)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	k := friendViewer{demo, viewer}
	if ids, ok := c.byViewer[k]; ok {
		return maps.Clone(ids), nil
	}
	ids, err := source.LoadFriendIDs(ctx, viewer)
	if err == nil {
		if c.byViewer == nil {
			c.byViewer = make(map[friendViewer]map[string]bool)
		}
		c.byViewer[k] = maps.Clone(ids)
	}
	return ids, err
}

func (c *FriendshipCache) AreFriends(ctx context.Context, source FriendshipReads, demo bool, first, second string) (bool, error) {
	if first == second || strings.TrimSpace(first) == "" || strings.TrimSpace(second) == "" {
		return false, nil
	}
	if c == nil {
		return source.PairExists(ctx, first, second)
	}
	ids, err := c.FriendIDs(ctx, source, demo, second)
	return ids[first], err
}
