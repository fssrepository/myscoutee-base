package service

import (
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
)

func TestUnreadCountersUseOnlyTheConfiguredChatChannel(t *testing.T) {
	for _, tc := range []struct {
		name         string
		presentation Presentation
		channel      string
		bucket       string
	}{
		{"shared chat", Presentation{}, "mainEvent", ""},
		{"event extension", Presentation{Channels: map[string]string{"event": "mainEvent"}}, "mainEvent", "event"},
		{"contact", Presentation{}, "contact", "contacts"},
		{"support", Presentation{}, "supportCase", "appSupport"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := Chats{Presentation: tc.presentation}
			for _, delta := range []int32{1, -2} {
				inc := c.counterUpdate(&api.Chat{ChannelType: tc.channel}, delta)["$inc"].(bson.M)
				if inc["activities.chats"] != delta || inc["activities.chat.all"] != delta {
					t.Fatalf("missing total: %v", inc)
				}
				want := 2
				if tc.bucket != "" {
					want++
					if inc["activities.chat."+tc.bucket] != delta {
						t.Fatalf("missing %s: %v", tc.bucket, inc)
					}
				}
				if len(inc) != want {
					t.Fatalf("unexpected counter: %v", inc)
				}
			}
		})
	}
}
