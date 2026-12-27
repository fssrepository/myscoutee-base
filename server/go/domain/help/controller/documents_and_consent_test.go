package controller

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/document"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func privacyRevision() document.HelpCenterRevision {
	return document.HelpCenterRevision{ID: "rev", DocumentType: "privacy", Version: new(int32(4)), Active: new(true), Sections: []document.HelpCenterSection{
		{ID: "required", Title: "  Required  "}, {ID: "second", Optional: new(true)}, {ID: "first", Optional: new(true)},
	}}
}
func TestHelpAndLandingDocuments(t *testing.T) {
	c := Config{Languages: map[string]string{"hu": "Magyar", "en": "English"}, Groups: []string{"team"}, Landing: []string{"front"}}
	for _, tc := range []struct {
		name, path string
		status     int
		replies    []bson.D
	}{
		{"unknown group", "/terms/active?baseGroupId=other", 400, nil},
		{"missing key", "/landing/explanation", 400, nil},
		{"unknown key", "/landing/explanation?contextKey=private", 404, nil},
		{"no guide", "/explanation/active", 200, nil},
		{"no revision", "/help/active?lang=fr", 200, []bson.D{mt.Rows("revisions")}},
		{"privacy", "/privacy/active?baseGroupId=team", 200, []bson.D{mt.Rows("revisions", privacyRevision())}},
		{"guide", "/landing/explanation?contextKey=front&groupId=team", 200, []bson.D{mt.Rows("fields", bson.M{"id": "one"}), mt.Rows("revisions", bson.M{"_id": "tour", "presentation": "tour", "active": true})}},
		{"storage failure", "/terms/active", 500, []bson.D{mt.Failure()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			mux := http.NewServeMux()
			if err := c.Register(t.Context(), mux, bootstrap.Databases{Real: f.DB}); err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("GET", tc.path, nil)
			r.Header.Set("Accept-Language", "de, hu-HU;q=0.9, en")
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if w.Code != tc.status || len(f.Commands) != len(tc.replies) {
				t.Fatal(w.Code, f.Commands)
			}
			if tc.status != 200 {
				return
			}
			var result object
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			switch tc.name {
			case "privacy":
				rev := result["activeRevision"].(object)
				if f.Commands[0].Lookup("filter", "baseGroupId").Type != bson.TypeNull || rev["lang"] != "hu" || rev["languageLabel"] != "Magyar" || rev["title"] != "Privacy revision v4" || rev["active"] != true {
					t.Fatal(rev)
				}
				sections := rev["sections"].([]any)
				if sections[0].(object)["title"] != "Required" || sections[0].(object)["optional"] != false || sections[1].(object)["optional"] != true {
					t.Fatal(sections)
				}
			case "guide":
				if result["activeRevision"].(object)["presentation"] != "tour" || len(result["guideFields"].([]any)) != 1 || f.Commands[1].Lookup("filter", "baseGroupId").StringValue() != "team" || f.Commands[1].Lookup("filter", "contextKey").StringValue() != "front" {
					t.Fatal(result)
				}
			default:
				if result["activeRevision"] != nil || len(result["revisions"].([]any)) != 0 {
					t.Fatal(result)
				}
				if tc.name == "no revision" && f.Commands[0].Lookup("filter", "lang").StringValue() != "en" {
					t.Fatal("wrong fallback")
				}
			}
		})
	}
}
func TestDocumentSectionProjection(t *testing.T) {
	for _, tc := range []struct{ kind, span, id, want, icon string }{
		{"terms", "compact", "a", "span-1", "rule"}, {"explanation", "wide", "b", "span-2", "tips_and_updates"}, {"privacy", "row", "c", "span-3", "policy"}, {"help", "", "contacts-card", "span-2", "help_outline"},
	} {
		s := document.HelpCenterSection{PanelSpan: tc.span, ID: tc.id, GuideStepID: "step", Optional: new(true), ImageURLs: []string{" a ", "a", "", "b", "c", "d", "e", "f", "g", "h", "i"}}
		got := ProjectSection(s, tc.kind)
		if got["panelSpan"] != tc.want || got["icon"] != tc.icon || got["optional"] != (tc.kind == "privacy") || (got["guideStepId"] != nil) != (tc.kind == "explanation") || !slices.Equal(got["imageUrls"].([]string), []string{"a", "b", "c", "d", "e", "f", "g", "h"}) {
			t.Fatal(got)
		}
	}
}
func TestConsentSavesOnlyOptionalSectionsAtStoredVersion(t *testing.T) {
	for _, tc := range []struct {
		name         string
		previous     int
		source, want string
	}{
		{"entry", 3, "entry", "entry"}, {"settings", 4, "unknown", "settings"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := bson.M{"_id": "consent", "revisionVersion": tc.previous, "acceptedAtIso": "previous"}
			f := mt.New(t, mt.Rows("revisions", privacyRevision()), mt.Rows("privacyConsents", old), mt.Written(1))
			a := service.Accounts{Sessions: service.Sessions{DB: f.DB, Demo: true}}
			req := api.Consent{UserID: " user ", RevisionID: "rev", RevisionVersion: new(int32(99)), Source: tc.source, ApprovedOptionalSectionIDs: []string{"second", "unknown", "required", "second", "first"}}
			body, err := json.Marshal(req)
			if err != nil {
				t.Fatal(err)
			}
			w := httptest.NewRecorder()
			saveConsent(w, httptest.NewRequest("POST", "/privacy/consents", strings.NewReader(string(body))), a, &service.Principal{}, service.Consents{DB: f.DB})
			var got api.Consent
			if err = json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 || got.UserID != "user" || got.Source != tc.want || got.RevisionVersion == nil || *got.RevisionVersion != 4 || !slices.Equal(got.ApprovedOptionalSectionIDs, []string{"first", "second"}) {
				t.Fatal(w.Code, got, err)
			}
			if (got.AcceptedAtISO == "previous") != (tc.previous == 4) || got.UpdatedAtISO == "" {
				t.Fatal("wrong acceptance instant", got)
			}
			stored := f.Commands[2].Lookup("updates", "0", "u").Document()
			if stored.Lookup("revisionVersion").AsInt64() != 4 || stored.Lookup("source").StringValue() != tc.want || strings.Contains(string(stored), "required") {
				t.Fatal(stored)
			}
		})
	}
}
func TestInvalidConsentNeverWrites(t *testing.T) {
	for _, tc := range []struct {
		body    string
		status  int
		replies []bson.D
	}{
		{"{", 400, nil}, {"{}", 400, nil}, {`{"userId":"u","revisionId":"r"}`, 404, []bson.D{mt.Rows("revisions", bson.M{"documentType": "terms"})}}, {`{"userId":"u","revisionId":"r"}`, 503, []bson.D{mt.Failure()}},
	} {
		f := mt.New(t, tc.replies...)
		w := httptest.NewRecorder()
		saveConsent(w, httptest.NewRequest("POST", "/privacy/consents", strings.NewReader(tc.body)), service.Accounts{Sessions: service.Sessions{DB: f.DB, Demo: true}}, nil, nil)
		if w.Code != tc.status || len(f.Commands) != len(tc.replies) {
			t.Fatal(w.Code, f.Commands)
		}
	}
}
