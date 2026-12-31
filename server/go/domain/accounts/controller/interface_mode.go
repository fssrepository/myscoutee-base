package controller

import (
	"net/http"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	access "github.com/fssrepository/myscoutee-base/server/go/domain/access/security"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

func editStatus(r *http.Request, a service.Accounts, p *service.Principal, subject string) int {
	return profilePermission(r, a, p, subject, "user.profile.edit")
}

func profilePermission(r *http.Request, a service.Accounts, p *service.Principal, subject, policy string) int {
	actor, _ := p.User["userId"].(string)
	if actor == "" || subject != actor {
		return http.StatusForbidden
	}
	if a.Demo || a.Config.MemberFallback() {
		return 0
	}
	allowed, err := access.Allows(r.Context(), a.DB, policy, actor, subject, subject, nil)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	if !allowed {
		return http.StatusForbidden
	}
	return 0
}

func interfaceMode(w http.ResponseWriter, r *http.Request, a service.Accounts, p *service.Principal) {
	var input struct {
		ID   string `json:"id"`
		Mode string `json:"interfaceMode"`
	}
	if bootstrap.DecodeJSON(r.Body, &input) != nil || strings.TrimSpace(input.ID) == "" || input.Mode != "lite" && input.Mode != "advanced" {
		w.WriteHeader(400)
		return
	}
	if code := editStatus(r, a, p, input.ID); code != 0 {
		w.WriteHeader(code)
		return
	}
	if _, err := a.DB.Collection("users").UpdateOne(r.Context(), bson.M{"userId": input.ID}, bson.M{"$set": bson.M{"interfaceMode": input.Mode}}); err != nil {
		w.WriteHeader(503)
	}
}
