package service

import (
	"encoding/json"
	"maps"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestConfigurationChanges(t *testing.T) {
	var update ConfigurationUpdate
	if err := json.Unmarshal([]byte(`{"adminEmails":["Test@example.org","test@example.org"],"socialLinks":[],"branding":{"productName":"Å😀","logoCharacterIndex":1,"logoUrl":""},"payment":{"providerId":"barion"},"firebase":{"authDomain":"EXAMPLE.ORG"}}`), &update); err != nil {
		t.Fatal(err)
	}
	admins, _, valid := update.Normalize()
	if !valid || len(admins) != 1 || admins[0] != "test@example.org" {
		t.Fatal(admins)
	}
	f := bson.M{"revision": int64(4), "active": true, "authenticationTestedRevision": int64(4), "messagingTestedRevision": int64(4)}
	p := bson.M{"providerId": "stripe", "credentialEnvelope": bson.M{}, "credentialMask": "••••1234"}
	row := bson.M{"branding": bson.M{"homeLabel": "Home", "revision": int64(2)}, "firebase": f, "payment": p}
	if code := update.Apply(row, []bson.M{{"id": "barion"}}, false, nil); code != 200 {
		t.Fatal(code)
	}
	if p["credentialEnvelope"] != nil || p["credentialMask"] != nil || p["providerId"] != "barion" {
		t.Fatal("old provider credential retained")
	}
	if f["active"] != false || f["revision"] != int64(5) || f["authenticationTestedRevision"] != nil || f["messagingTestedRevision"] != nil {
		t.Fatal("stale capability proof")
	}
	f["active"] = true
	if update.applyFirebase(f) != 200 || f["active"] != true || f["revision"] != int64(5) {
		t.Fatal("unchanged client invalidated")
	}
	if _, ok := baseURL("https://example.org/a/%2e%2e/b"); ok {
		t.Fatal("traversal accepted")
	}
}

func TestNormalizePublicLinksAndAdminList(t *testing.T) {
	var u ConfigurationUpdate
	if err := json.Unmarshal([]byte(`{"adminEmails":[" A@example.org ","a@example.org"],"branding":{},"socialLinks":[{"provider":" SITE ","label":"Visit","url":"https://EXAMPLE.org:443/info"}]}`), &u); err != nil {
		t.Fatal(err)
	}
	link := u.Links[0]
	u.Links = append(u.Links, link)
	admins, links, ok := u.Normalize()
	if !ok || len(admins) != 1 || admins[0] != "a@example.org" || len(links) != 1 {
		t.Fatal(admins, links, ok)
	}
	row := links[0].(bson.M)
	if row["provider"] != "site" || row["icon"] != nil || row["handle"] != nil {
		t.Fatal(row)
	}
	for _, change := range []func(*ConfigurationUpdate){
		func(r *ConfigurationUpdate) { r.Branding = nil },
		func(r *ConfigurationUpdate) { r.Admins = nil },
		func(r *ConfigurationUpdate) { r.Admins = make([]string, 33) },
		func(r *ConfigurationUpdate) { r.Admins = []string{"invalid"} },
		func(r *ConfigurationUpdate) { r.Admins = []string{strings.Repeat("x", 254) + "@example.org"} },
		func(r *ConfigurationUpdate) { r.Links = nil },
		func(r *ConfigurationUpdate) { r.Links = make([]map[string]*string, 13) },
	} {
		bad := u
		change(&bad)
		if _, _, valid := bad.Normalize(); valid {
			t.Fatalf("invalid update: %+v", bad)
		}
	}
	for _, target := range []string{"", "%zz", "http://example.org", "http://example.org/info", "https://user@example.org", "https:///missing", "https://example.org/a b", "https://example.org/a\\b", "https://example.org/info"} {
		bad := u
		bad.Links = append(bad.Links, map[string]*string{"provider": new("site"), "label": new("Other"), "url": &target})
		if _, _, valid := bad.Normalize(); valid {
			t.Error(target)
		}
	}
	for _, field := range []string{"provider", "label", "url", "icon", "handle"} {
		bad := u
		bad.Links = []map[string]*string{maps.Clone(link)}
		bad.Links[0][field] = new("control\ncharacter")
		if _, _, valid := bad.Normalize(); valid {
			t.Error(field)
		}
	}
}

func TestOperatorBrandingAndPrivacyFields(t *testing.T) {
	for _, logo := range []string{"", "assets/logo/heart.webp", "assets/logo/heart.png", "/media/public?size=mini&key=logo"} {
		if !validLogo(logo) {
			t.Error(logo)
		}
	}
	for _, logo := range []string{"%zz", "assets/logo/template.svg", "https://example.org/heart.png", "/media/public?key=", "/media/public?key=logo#frag", "/media/public?name=key=value"} {
		if validLogo(logo) {
			t.Error(logo)
		}
	}
	for _, url := range []string{"", "https://shop.example/", "http://localhost:8000", "http://127.0.0.1", "http://[::1]:8000"} {
		if normalized, ok := baseURL(url); !ok || normalized != strings.TrimRight(url, "/") {
			t.Error(url, normalized)
		}
	}
	for _, url := range []string{"%zz", "https://u@shop.example", "https://shop.example?a=b", "https:///no-host", "ftp://localhost", "https://shop.example/" + strings.Repeat("a", 2048)} {
		if _, ok := baseURL(url); ok {
			t.Error(url)
		}
	}
	var valid ConfigurationUpdate
	if err := json.Unmarshal([]byte(`{"branding":{"productName":"Å😀","logoUrl":""}}`), &valid); err != nil {
		t.Fatal(err)
	}
	if code := valid.Apply(bson.M{"branding": bson.M{"revision": int64(math.MaxInt64)}}, nil, false, nil); code != 409 {
		t.Fatal(code)
	}
	for name, change := range map[string]func(*ConfigurationUpdate){
		"blank":        func(u *ConfigurationUpdate) { u.Branding.Name = " " },
		"control":      func(u *ConfigurationUpdate) { u.Branding.Name = "a\nb" },
		"index":        func(u *ConfigurationUpdate) { u.Branding.Index = -2 },
		"rune":         func(u *ConfigurationUpdate) { u.Branding.Index = 2 },
		"missing logo": func(u *ConfigurationUpdate) { u.Branding.Logo = nil },
		"invalid logo": func(u *ConfigurationUpdate) { u.Branding.Logo = new("external") },
		"long home":    func(u *ConfigurationUpdate) { u.Branding.Home = strings.Repeat("a", 121) },
		"long logo":    func(u *ConfigurationUpdate) { u.Branding.Logo = new(strings.Repeat("a", 2049)) },
		"owner only":   func(u *ConfigurationUpdate) { u.Contact = map[string]string{"dataControllerName": "Name"} },
		"contact": func(u *ConfigurationUpdate) {
			u.Contact = map[string]string{"dataControllerName": "Name", "privacyContactEmail": "bad"}
		},
		"long contact": func(u *ConfigurationUpdate) {
			u.Contact = map[string]string{"privacyContactEmail": strings.Repeat("x", 255)}
		},
		"long owner": func(u *ConfigurationUpdate) {
			u.Contact = map[string]string{"dataControllerName": strings.Repeat("x", 161)}
		},
		"integration": func(u *ConfigurationUpdate) { u.Integration = map[string]string{"publicBaseUrl": "http://example.org"} },
		"payment":     func(u *ConfigurationUpdate) { u.Payment = map[string]*string{"providerId": new("unknown")} },
	} {
		t.Run(name, func(t *testing.T) {
			u := valid
			brand := *valid.Branding
			u.Branding = &brand
			row := bson.M{"branding": bson.M{}, "payment": bson.M{}}
			change(&u)
			if code := u.Apply(row, []bson.M{}, false, nil); code != 400 {
				t.Fatal(code)
			}
		})
	}
}

func TestOperatorCredentialChanges(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master")
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", path)
	providers := []bson.M{{"id": "stripe"}}
	u := ConfigurationUpdate{Firebase: map[string]*string{"authenticationCredential": new("credential")}, Payment: map[string]*string{"credential": new("abcd"), "providerId": new("stripe"), "publicBaseUrl": new("https://example.org")}}
	if u.applyFirebase(bson.M{}) != 503 || u.applyPayment(bson.M{}, providers, false, nil) != 503 {
		t.Fatal("missing master key")
	}
	if err := os.WriteFile(path, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"authentication", "messaging"} {
		f := bson.M{"active": true, "revision": int64(2), "activatedAt": "before"}
		u.Firebase = map[string]*string{field + "Credential": new(" credential "), "projectId": new("test"), "authDomain": new("AUTH.Example.ORG")}
		if code := u.applyFirebase(f); code != 200 || f["active"] != false || f["revision"] != int64(3) || f["activatedAt"] != nil || f["projectId"] != "test" || f["publicClient"].(bson.M)["authDomain"] != "auth.example.org" {
			t.Fatal(code)
		}
		secret := f[field+"CredentialEnvelope"].(dto.EncryptedSecret)
		if value, err := (DeploymentSecrets{}).Decrypt("firebase-"+field+"-credential", secret); err != nil || value != "credential" {
			t.Fatal("credential round trip", err)
		}
		u.Firebase[field+"Credential"] = new(" ")
		if u.applyFirebase(f) != 200 || f["revision"] != int64(3) || f[field+"CredentialEnvelope"] != secret {
			t.Fatal("empty replacement changed the credential")
		}
	}
	for field, value := range map[string]string{"authenticationCredential": strings.Repeat("x", 65537), "apiKey": strings.Repeat("x", 257), "authDomain": "https://example.org"} {
		u.Firebase = map[string]*string{field: &value}
		if code := u.applyFirebase(bson.M{}); code != 400 {
			t.Fatal(field, code)
		}
	}
	u.Firebase = map[string]*string{"projectId": new("new")}
	if code := u.applyFirebase(bson.M{"revision": int64(math.MaxInt64)}); code != 409 {
		t.Fatal(code)
	}
	payment := bson.M{}
	u.Payment["exchangeRateUrl"] = new(" https://rates.example ")
	allow := func(value string, demo bool) bool { return value == "https://rates.example" && demo }
	if u.applyPayment(payment, providers, false, allow) != 400 || u.applyPayment(payment, providers, true, allow) != 200 || payment["credentialMask"] != "••••" || payment["exchangeRateUrl"] != "https://rates.example" {
		t.Fatal("exchange or masking")
	}
	u.Payment = map[string]*string{"providerId": new("stripe"), "credential": new(strings.Repeat("x", 16385))}
	if code := u.applyPayment(payment, providers, false, nil); code != 400 {
		t.Fatal(code)
	}
}

func TestApplyPublicOperatorContacts(t *testing.T) {
	var update ConfigurationUpdate
	if err := json.Unmarshal([]byte(`{"branding":{"productName":"Sample","logoUrl":""},"privacyContact":{"dataControllerName":" Owner ","privacyContactEmail":" Privacy@Example.org "},"integration":{"publicBaseUrl":"https://app.example.org/"}}`), &update); err != nil {
		t.Fatal(err)
	}
	row := bson.M{"branding": bson.M{}}
	if code := update.Apply(row, nil, false, nil); code != 200 || row["privacyContact"].(bson.M)["privacyContactEmail"] != "privacy@example.org" || row["privacyContact"].(bson.M)["dataControllerName"] != "Owner" || row["integration"].(bson.M)["publicBaseUrl"] != "https://app.example.org" {
		t.Fatal(code, row)
	}
	for _, mail := range []string{"", "invalid@domain", strings.Repeat("a", 255)} {
		update.Contact["privacyContactEmail"] = mail
		if code := update.Apply(bson.M{"branding": bson.M{}}, nil, false, nil); code != 400 {
			t.Fatal("invalid contact accepted", code)
		}
	}
}

func TestClearOptionalConfigurationWithoutSupplyingCredentials(t *testing.T) {
	var u ConfigurationUpdate
	if err := json.Unmarshal([]byte(`{"branding":{"productName":"Sample","logoUrl":""},"privacyContact":{},"firebase":{"authDomain":" "}}`), &u); err != nil {
		t.Fatal(err)
	}
	web := bson.M{"authDomain": "example.org"}
	f := bson.M{"publicClient": web, "revision": 1, "active": true}
	row := bson.M{"branding": bson.M{}, "firebase": f}
	providers := []bson.M{{"id": "stripe"}}
	if code := u.Apply(row, providers, false, nil); code != 200 || web["authDomain"] != "" || f["active"] != false || row["privacyContact"].(bson.M)["privacyContactEmail"] != "" {
		t.Fatal(code, row)
	}
	payment := bson.M{"providerId": "stripe"}
	u.Payment = map[string]*string{"providerId": new("stripe")}
	if code := u.applyPayment(payment, providers, false, nil); code != 200 || payment["credentialEnvelope"] != nil || payment["providerId"] != "stripe" {
		t.Fatal(code, payment)
	}
}
