package transport

import (
	"errors"
	"net/http"
	"strings"
	"testing"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/internal/transporttest"
)

func TestDirectoryReadsEncodeOwnerAndCheckChatResults(t *testing.T) {
	ctx := t.Context()
	owner, chat, group := "owner +/&", "chat?é", "group#a"
	r := Remote{transporttest.Remote(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.Method != "GET" || r.Header.Get(support.ModeHeader) != "DEMO" {
			t.Error("wrong directory request")
		}
		switch r.URL.Path {
		case Entry:
			if q.Get("ownerId") != owner || q.Get("chatId") != chat {
				t.Error(q)
			}
			w.Write([]byte(`{"ownerId":"owner +/&","chatId":"chat?é","unread":2}`))
		case Entries:
			if q.Get("chatId") != chat {
				t.Error(q)
			}
			w.Write([]byte(`[{"ownerId":"one"},{"ownerId":"two"}]`))
		case Unread:
			if q.Get("ownerId") != owner {
				t.Error(q)
			}
			w.Write([]byte(`{"version":"rev"}`))
		case Counts:
			if q.Get("baseGroupId") != group {
				t.Error(q)
			}
			w.Write([]byte(`{"open":3,"closed":0}`))
		default:
			t.Error(r.URL.Path)
		}
	}))}
	if entry, err := r.FindByOwner(ctx, &owner, &chat); err != nil || entry == nil || entry.OwnerID != owner || entry.ChatID != chat || entry.Unread == nil || *entry.Unread != 2 {
		t.Fatal(entry, err)
	}
	if got, err := r.FindByChat(ctx, &chat); err != nil || len(got) != 2 || got[0].OwnerID != "one" || got[1].OwnerID != "two" {
		t.Fatal(got, err)
	}
	if got, err := r.UnreadVersion(ctx, &owner); err != nil || got != "rev" {
		t.Fatal(got, err)
	}
	if got, err := r.SupportCaseCounts(ctx, &group); err != nil || got["open"] != 3 || len(got) != 2 {
		t.Fatal(got, err)
	}
}

func TestDirectoryRejectsUnresolvedValuesAndOversizedIDs(t *testing.T) {
	ctx := t.Context()
	for _, tc := range []struct {
		status  int
		reason  string
		missing bool
	}{
		{404, "NOT_FOUND", true}, {404, "OTHER", false}, {503, "NOT_FOUND", false}, {200, "", false},
	} {
		r := Remote{transporttest.Remote(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if tc.status != 200 {
				w.WriteHeader(tc.status)
				w.Write([]byte(`{"code":"` + tc.reason + `"}`))
				return
			}
			switch r.URL.Path {
			case Entry:
				w.Write([]byte("null"))
			case Entries:
				w.Write([]byte("[null]"))
			case Counts:
				if r.URL.Query().Has("baseGroupId") {
					w.Write([]byte(`{"open":null}`))
				} else {
					w.Write([]byte(`{"open":-1}`))
				}
			}
		}))}
		if entry, err := r.FindByOwner(ctx, nil, nil); entry != nil || (err == nil) != tc.missing {
			t.Fatal(tc, entry, err)
		}
		if _, err := r.FindByChat(ctx, nil); err == nil {
			t.Error("missing directory error")
		}
		for _, group := range []*string{nil, new("group")} {
			if _, err := r.SupportCaseCounts(ctx, group); err == nil {
				t.Error("missing count error")
			}
		}
		r.Mode = "invalid"
		if _, err := r.FindByOwner(ctx, nil, nil); err == nil {
			t.Fatal("transport failure ignored")
		}
	}
	id := strings.Repeat("x", 513)
	var r Remote
	_, ownerErr := r.FindByOwner(ctx, &id, nil)
	_, entriesErr := r.FindByChat(ctx, &id)
	_, unreadErr := r.UnreadVersion(ctx, &id)
	_, countsErr := r.SupportCaseCounts(ctx, &id)
	for _, err := range []error{ownerErr, entriesErr, unreadErr, countsErr} {
		if !errors.Is(err, support.ErrInvalid) {
			t.Error(err)
		}
	}
}
