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
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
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

func TestConsentLookupValidatesQueryAndFallsBackToMostRecent(t *testing.T) {
	const path = "/privacy/consents?"
	const query = "userId=%20member%20&revisionId=%20rev%20"
	old := mt.Rows("privacyConsents", bson.M{"userId": "member", "revisionId": "old", "revisionVersion": int32(0), "source": "legacy", "approvedOptionalSectionIds": bson.A{"second", "first", "second"}})
	empty := mt.Rows("privacyConsents")
	for _, tc := range []struct {
		name, query string
		status      int
		replies     []bson.D
		found       bool
	}{
		{"missing user", "revisionId=rev", 400, nil, false}, {"missing revision", "userId=member", 400, nil, false},
		{"bad version", query + "&revisionVersion=2147483648", 400, nil, false},
		{"read error", query, 503, []bson.D{mt.Failure()}, false},
		{"no consent", query, 200, []bson.D{empty, empty}, false},
		{"latest", query + "&revisionVersion=2", 200, []bson.D{empty, old}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, db := accounttest.New(t, tc.replies...)
			mux := http.NewServeMux()
			RegisterConsents(mux, auth)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member("GET", path+tc.query, ""))
			if w.Code != tc.status || len(db.Commands) != 1+len(tc.replies) {
				t.Fatal(w.Code, db.Commands)
			}
			if !tc.found {
				if w.Body.Len() != 0 {
					t.Fatal(w.Body)
				}
				return
			}
			var c api.Consent
			if json.Unmarshal(w.Body.Bytes(), &c) != nil || c.RevisionVersion == nil || *c.RevisionVersion != 1 || c.Source != "settings" || c.RevisionID != "old" || !slices.Equal(c.ApprovedOptionalSectionIDs, []string{"first", "second"}) {
				t.Fatal(w.Body)
			}
			if db.Commands[1].Lookup("filter", "revisionId").StringValue() != "rev" || db.Commands[2].Lookup("filter", "userId").StringValue() != "member" || db.Commands[2].Lookup("sort", "updatedAtIso").AsInt64() != -1 {
				t.Fatal(db.Commands)
			}
		})
	}
}

func TestConsentSubmitChecksPolicyBeforeReadingRevision(t *testing.T) {
	t.Setenv("SPRING_PROFILES_ACTIVE", "prod")
	t.Setenv("MEMBER_USER", "")
	const body = `{"userId":"member","revisionId":"rev","approvedOptionalSectionIds":["included","excluded"]}`
	policy := mt.Rows("accessPolicyDefinitions", bson.M{"permission": "privacy.consent.submit", "resourceType": "user", "required": bson.A{"actorMatchesSubject", "noExplicitDeny"}})
	grants := mt.Rows("accessGrants")
	rev := mt.Rows("revisions", bson.M{"documentType": "privacy", "sections": bson.A{bson.M{"id": "included", "optional": true}, bson.M{"id": "excluded", "optional": false}}})
	for _, tc := range []struct {
		name, body string
		status     int
		replies    []bson.D
	}{
		{"missing revision", `{"userId":"member"}`, 400, nil},
		{"trailing data", body + " {}", 400, nil},
		{"unavailable", body, 503, []bson.D{mt.Failure()}},
		{"denied", body, 403, []bson.D{policy, mt.Rows("accessGrants", bson.M{"effect": "deny"})}},
		{"other account", `{"userId":"other","revisionId":"rev"}`, 403, []bson.D{policy, grants}},
		{"unknown revision", body, 404, []bson.D{policy, grants, mt.Rows("revisions")}},
		{"write error", body, 503, []bson.D{policy, grants, rev, mt.Rows("privacyConsents"), mt.Failure()}},
		{"record", body, 200, []bson.D{policy, grants, rev, mt.Rows("privacyConsents"), mt.Written(1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, db := accounttest.New(t, tc.replies...)
			mux := http.NewServeMux()
			RegisterConsents(mux, auth)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member("POST", "/privacy/consents", tc.body))
			if w.Code != tc.status || len(db.Commands) != 1+len(tc.replies) {
				t.Fatal(w.Code, len(db.Commands))
			}
			if len(tc.replies) > 0 && db.Commands[1].Lookup("filter", "policyKey").StringValue() != "privacy.consent.submit" {
				t.Fatal(db.Commands[1])
			}
			if tc.status == 200 {
				var c api.Consent
				if json.Unmarshal(w.Body.Bytes(), &c) != nil || c.RevisionVersion == nil || *c.RevisionVersion != 1 || !slices.Equal(c.ApprovedOptionalSectionIDs, []string{"included"}) {
					t.Fatal(w.Body)
				}
			}
		})
	}
}

func TestGuideDefaultsAndCursorFailures(t *testing.T) {
	c := Config{}
	if c.Language("", "zz") != "en" || HeaderColor(" green ") != "green" || Presentation("explanation", "other") != "document" {
		t.Fatal("document defaults")
	}
	if got := ProjectRevision(&document.HelpCenterRevision{Title: " My title "}, "terms", "en", "English", ""); got["title"] != "My title" {
		t.Fatal(got)
	}
	if rows, err := GuideFields(t.Context(), nil, ""); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	mux := http.NewServeMux()
	f := mt.New(t, mt.Failure(), mt.Rows("fields", bson.M{"v": bson.M{}}))
	if err := c.Register(t.Context(), mux, bootstrap.Databases{Real: f.DB}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path string
		want int
	}{{"/landing/explanation", 404}, {"/explanation/active?contextKey=guide", 500}} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", tc.path, nil))
		if w.Code != tc.want {
			t.Fatal(w.Code)
		}
	}
	cursor := bson.M{"id": int64(1), "ns": "test.fields", "firstBatch": bson.A{bson.M{"id": "one"}}}
	bad := mt.New(t, bson.D{{Key: "ok", Value: 1}, {Key: "cursor", Value: cursor}}, mt.Failure())
	if _, err := GuideFields(t.Context(), bad.DB, "key"); err == nil {
		t.Fatal("cursor failure ignored", bad.Commands)
	}
}

func TestConsentVersionAndMemberFallback(t *testing.T) {
	for _, v := range []int32{0, 4} {
		c := api.Consent{RevisionVersion: &v}
		consentResponse(httptest.NewRecorder(), &c, nil)
		if *c.RevisionVersion != max(1, v) {
			t.Fatal(c)
		}
	}
	t.Setenv("MEMBER_USER", "member@example.org")
	auth, f := accounttest.New(t, mt.Rows("revisions"))
	mux := http.NewServeMux()
	RegisterConsents(mux, auth)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, accounttest.Member("POST", "/privacy/consents", `{"userId":"member","revisionId":"missing"}`))
	if w.Code != 404 || len(f.Commands) != 2 || f.Commands[1].Lookup("find").StringValue() != "helpCenterRevisions" {
		t.Fatal(w.Code, f.Commands)
	}
}

func TestExactConsentWithoutVersionSkipsFallback(t *testing.T) {
	auth, f := accounttest.New(t, mt.Rows("privacyConsents", bson.M{"userId": "member", "revisionId": "exact"}))
	mux := http.NewServeMux()
	RegisterConsents(mux, auth)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, accounttest.Member("GET", "/privacy/consents?userId=member&revisionId=exact", ""))
	var got api.Consent
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.RevisionID != "exact" || got.RevisionVersion == nil || *got.RevisionVersion != 1 || len(f.Commands) != 2 {
		t.Fatal(w.Code, w.Body, len(f.Commands))
	}
	if f.Commands[1].Lookup("filter", "revisionId").StringValue() != "exact" {
		t.Fatal("did not use requested revision")
	}
}
