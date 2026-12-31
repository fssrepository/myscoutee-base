package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/v2/bson"
	"golang.org/x/mod/semver"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

type Config struct {
	DemoProvider func(context.Context) (any, int)
}

var provider = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)
var email = regexp.MustCompile(`^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$`)

func str(doc bson.M, key string) string { s, _ := doc[key].(string); return strings.TrimSpace(s) }
func integer(value any) int64 {
	switch n := value.(type) {
	case int32:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	}
	return 0
}

func links(data bson.A) ([]bson.M, bool) {
	result := []bson.M{}
	providers, urls := map[string]bool{}, map[string]bool{}
	for _, v := range data {
		row, _ := v.(bson.M)
		link := bson.M{}
		for key, limit := range map[string]int{"provider": 32, "label": 80, "url": 2048, "icon": 64, "handle": 80} {
			text := str(row, key)
			if utf8.RuneCountInString(text) > limit || strings.IndexFunc(text, unicode.IsControl) >= 0 {
				return nil, false
			}
			if text != "" {
				link[key] = text
			} else if key == "icon" || key == "handle" {
				link[key] = nil
			} else {
				return nil, false
			}
		}
		name := strings.ToLower(str(row, "provider"))
		href := str(row, "url")
		u, err := url.Parse(href)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || !provider.MatchString(name) || providers[name] || urls[href] {
			return nil, false
		}
		providers[name] = true
		urls[href] = true
		link["provider"] = name
		result = append(result, link)
	}
	return result, data != nil
}

func publicDeployment(row bson.M, payments bool) (bson.M, bool) {
	// A data migration may advance the stored schema without changing these fields.
	const minimumSchema = "v1.6.0"
	schema, _ := row["schemaVersion"].(string)
	v := "v" + schema
	if semver.Canonical(v) != v || semver.Prerelease(v) != "" ||
		semver.Major(v) != semver.Major(minimumSchema) || semver.Compare(v, minimumSchema) < 0 {
		return nil, false
	}
	brand, _ := row["branding"].(bson.M)
	f, _ := row["firebase"].(bson.M)
	contact, _ := row["privacyContact"].(bson.M)
	social, _ := row["socialLinks"].(bson.A)
	items, ok := links(social)
	name, home, index := str(brand, "productName"), str(brand, "homeLabel"), integer(brand["logoCharacterIndex"])
	if !ok || row["version"] == nil || contact == nil || row["integration"] == nil || f["projectId"] == nil || integer(f["revision"]) < 0 || name == "" || home == "" || brand["logoUrl"] == nil || brand["revision"] == nil || integer(brand["revision"]) < 0 || index < -1 || index >= int64(utf8.RuneCountInString(name)) {
		return nil, false
	}
	if f["active"] == true {
		if _, ok := service.FirebaseClient(f); !ok {
			return nil, false
		}
	}
	owner, mail := str(contact, "dataControllerName"), str(contact, "privacyContactEmail")
	if (owner == "") != (mail == "") || utf8.RuneCountInString(owner) > 160 || len(mail) > 254 || strings.IndexFunc(owner+mail, unicode.IsControl) >= 0 ||
		(mail != "" && (!email.MatchString(mail) || strings.ToLower(mail) != mail)) ||
		(contact["dataControllerName"] != nil && contact["dataControllerName"] != owner) || (contact["privacyContactEmail"] != nil && contact["privacyContactEmail"] != mail) {
		return nil, false
	}
	result := bson.M{"productName": name, "homeLabel": home, "logoCharacterIndex": index, "revision": integer(brand["revision"]), "logoUrl": str(brand, "logoUrl"), "firebaseMessagingConfigured": f["messagingCredentialEnvelope"] != nil, "socialLinks": items, "privacyContact": bson.M{"configured": owner != "", "dataControllerName": owner, "privacyContactEmail": mail}}
	if enabled, configured := row["interfaceModeSwitchEnabled"].(bool); configured {
		result["interfaceModeSwitchEnabled"] = enabled
	}
	if payments {
		payment, _ := row["payment"].(bson.M)
		id := str(payment, "providerId")
		if payment == nil || payment["credentialEnvelope"] != nil && (id == "" || str(payment, "publicBaseUrl") == "" || str(payment, "credentialMask") == "" || strings.EqualFold(id, "barion") && str(payment, "merchantAccount") == "") {
			return nil, false
		}
		result["paymentProviderId"] = nil
		if id != "" {
			result["paymentProviderId"] = id
		}
	}
	return result, true
}

func (c Config) Register(_ context.Context, mux *http.ServeMux, db bootstrap.Databases) error {
	for _, client := range []bool{false, true} {
		path := "/deployment/configuration"
		if client {
			path += "/firebase-config"
		}
		mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
			demo := bootstrap.IsDemo(r)
			if client {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Pragma", "no-cache")
				if demo {
					w.WriteHeader(204)
					return
				}
			}
			var row bson.M
			err := db.For(r).Collection("deploymentConfigurations").FindOne(r.Context(), bson.M{"_id": "deployment-configuration"}).Decode(&row)
			public, ok := publicDeployment(row, c.DemoProvider != nil)
			if err != nil || !ok {
				w.WriteHeader(503)
				return
			}
			if client {
				f := row["firebase"].(bson.M)
				if f["active"] != true {
					w.WriteHeader(204)
					return
				}
				if !verified(f) {
					w.WriteHeader(503)
					return
				}
				public, _ = service.FirebaseClient(f)
			} else if demo && c.DemoProvider != nil {
				value, status := c.DemoProvider(r.Context())
				if status != 200 {
					w.WriteHeader(status)
					return
				}
				public["paymentProviderId"] = value
			}
			if !client {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Add("Vary", "User-Agent")
				// Presentation only. Never copy arbitrary edge fields into the public response.
				var entry struct {
					Default   string   `json:"defaultWorkspaceType"`
					Available []string `json:"availableWorkspaceTypes"`
				}
				if raw := r.Header.Get("X-MyScoutee-Landing"); raw != "" && json.Unmarshal([]byte(raw), &entry) == nil && slices.Contains(entry.Available, entry.Default) {
					public["defaultWorkspaceType"] = entry.Default
					public["availableWorkspaceTypes"] = entry.Available
				}
			}
			bootstrap.JSON(w, 200, public)
		})
	}
	return nil
}
