package service

import (
	"encoding/base64"
	"reflect"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestDecodeSessionRequiresCompleteBoundedIdentity(t *testing.T) {
	const session = "device:1"
	nonce := strings.Repeat("a", 64)
	encoded := func(value string) string { return base64.RawURLEncoding.EncodeToString([]byte(value)) }
	valid := encoded("member") + "." + encoded(session) + "." + nonce
	for _, tc := range []struct {
		name, token, user, id string
	}{
		{"opaque session", valid, "member", session},
		{"padded session", "bWVtYmVy.ZGV2aWNlOjE=." + nonce, "member", session},
		{"oversized token", strings.Repeat("x", 1025), "", ""},
		{"invalid encoding", "!." + encoded(session) + "." + nonce, "", ""},
		{"missing identity", "." + encoded(session) + "." + nonce, "", ""},
		{"invalid user encoding", encoded("\xff") + "." + encoded(session) + "." + nonce, "", ""},
		{"oversized user", encoded(strings.Repeat("x", 257)) + "." + encoded(session) + "." + nonce, "", ""},
		{"invalid session separator", encoded("member") + "." + encoded("one/two") + "." + nonce, "", ""},
		{"truncated nonce", valid[:len(valid)-1], "", ""},
		{"trailing field", valid + ".extra", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			user, id := decodeSession(tc.token)
			if user != tc.user || id != tc.id {
				t.Fatalf("decoded user and session = %q, %q, want %q, %q", user, id, tc.user, tc.id)
			}
		})
	}
}

func TestSessionAdmissionChecksQuotaAndDuplicateInSameWrite(t *testing.T) {
	for _, tc := range []struct {
		name   string
		limit  int
		absent string
	}{
		{"unlimited still checks duplicate", -1, ""},
		{"block third session", 2, "activeSessions.1"},
		{"custom limit blocks fourth session", 3, "activeSessions.2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			want := bson.M{"_id": "member", "activeSessions.sessionId": bson.M{"$ne": "device"}}
			if tc.absent != "" {
				want[tc.absent] = bson.M{"$exists": false}
			}
			got := (Sessions{Limit: tc.limit}).admissionFilter("member", "device")
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("filter = %v, want %v", got, want)
			}
		})
	}
}

func TestLoginRejectsMalformedIdentifiersBeforeStorage(t *testing.T) {
	for _, l := range []Login{
		{SessionID: "device:1", AttemptID: "try:1"},
		{UserID: "member", SessionID: " ", AttemptID: "try:1"},
		{UserID: "member", SessionID: "device:1", AttemptID: "bad/attempt"},
	} {
		if _, err := (Sessions{}).Register(t.Context(), l, nil); err != ErrLoginID {
			t.Errorf("login %+v got %v", l, err)
		}
	}
}

func TestLoginClientLabels(t *testing.T) {
	for _, tc := range []struct{ agent, browser, os, device string }{
		{"Windows Chrome/98 Safari/537 Edg/98", "Edge", "Windows", "desktop"},
		{"Linux Android Chrome/100 Mobile Safari/537", "Chrome", "Android", "mobile"},
		{"Macintosh Mac OS Safari/17", "Safari", "macOS", "desktop"},
		{"Android Chrome/100", "Chrome", "Android", "mobile"},
		{"iPhone Mac OS Safari/17", "Safari", "iOS", "mobile"},
		{"", "Browser", "unknown OS", "desktop"},
	} {
		browser, os, device := client(tc.agent)
		if browser != tc.browser || os != tc.os || device != tc.device {
			t.Errorf("%s: %s %s %s", tc.agent, browser, os, device)
		}
	}
}
