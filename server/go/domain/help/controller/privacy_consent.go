package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/access/security"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	auth "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/document"
)

func consentSource(s string) string {
	if strings.TrimSpace(s) == "entry" {
		return "entry"
	}
	return "settings"
}

func consentResponse(w http.ResponseWriter, c *api.Consent, err error) {
	if err != nil {
		w.WriteHeader(503)
		return
	}
	if c == nil {
		return
	}
	c.ApprovedOptionalSectionIDs = util.DistinctIDs(c.ApprovedOptionalSectionIDs)
	slices.Sort(c.ApprovedOptionalSectionIDs)
	c.Source = consentSource(c.Source)
	if c.RevisionVersion == nil || *c.RevisionVersion < 1 {
		v := int32(1)
		c.RevisionVersion = &v
	}
	bootstrap.JSON(w, 200, c)
}

type Consents interface {
	ForRevisionOrLatest(context.Context, string, string) (*api.Consent, error)
	Record(context.Context, string, string, int32, []string, string) (*api.Consent, error)
}

func RegisterConsents(mux *http.ServeMux, authn *auth.Auth) {
	RegisterConsentRoutes(mux, authn, func(a service.Accounts) Consents { return service.Consents{DB: a.DB} })
}

func RegisterConsentRoutes(mux *http.ServeMux, authn *auth.Auth, selectConsents func(service.Accounts) Consents) {
	mux.HandleFunc("GET /privacy/consents", authn.Require(func(w http.ResponseWriter, r *http.Request, a service.Accounts, p *service.Principal) {
		q := r.URL.Query()
		user := strings.TrimSpace(q.Get("userId"))
		id := strings.TrimSpace(q.Get("revisionId"))
		if user == "" || id == "" {
			w.WriteHeader(400)
			return
		}
		if version := q.Get("revisionVersion"); version != "" {
			if _, err := strconv.ParseInt(version, 10, 32); err != nil {
				w.WriteHeader(400)
				return
			}
		}
		c, err := selectConsents(a).ForRevisionOrLatest(r.Context(), user, id)
		consentResponse(w, c, err)
	}))
	mux.HandleFunc("POST /privacy/consents", authn.Require(func(w http.ResponseWriter, r *http.Request, a service.Accounts, p *service.Principal) {
		saveConsent(w, r, a, p, selectConsents(a))
	}))
}

func saveConsent(w http.ResponseWriter, r *http.Request, a service.Accounts, p *service.Principal, consents Consents) {
	var input api.Consent
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		w.WriteHeader(400)
		return
	}
	user, id := strings.TrimSpace(input.UserID), strings.TrimSpace(input.RevisionID)
	if user == "" || id == "" {
		w.WriteHeader(400)
		return
	}
	ctx := r.Context()
	if !a.Demo && !a.Config.MemberFallback() {
		allowed, err := security.Allows(ctx, a.DB, "privacy.consent.submit", p.UserID, user, user, nil)
		if err != nil {
			w.WriteHeader(503)
			return
		}
		if !allowed {
			w.WriteHeader(403)
			return
		}
	}
	rev, err := store.One[document.HelpCenterRevision](a.DB.Collection(document.HelpCenterRevisionCollection).FindOne(ctx, bson.M{"_id": store.MongoID(id)}))
	if err != nil {
		w.WriteHeader(503)
		return
	}
	if rev == nil || !strings.EqualFold(strings.TrimSpace(rev.DocumentType), "privacy") {
		w.WriteHeader(404)
		return
	}
	optional := make(map[string]bool)
	for _, section := range rev.Sections {
		if section.Optional != nil && *section.Optional {
			optional[strings.TrimSpace(section.ID)] = true
		}
	}
	approved := slices.DeleteFunc(util.DistinctIDs(input.ApprovedOptionalSectionIDs), func(key string) bool { return !optional[key] })
	version := int32(1)
	if rev.Version != nil {
		version = max(version, *rev.Version)
	}
	c, err := consents.Record(ctx, user, id, version, approved, consentSource(input.Source))
	consentResponse(w, c, err)
}
