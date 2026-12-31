package service

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	mongoconfig "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestFirebaseOperatorChecksBeforeDelivery(t *testing.T) {
	var destinations []string
	var lookups int
	enabled := true
	f := firebaseTransport(t, func(r *http.Request, body record) *http.Response {
		switch r.URL.Path {
		case "/v1beta1/projects/sample/webApps/app/config":
			if r.Method != "GET" || r.URL.Host != "firebase.googleapis.com" {
				t.Fatal("web configuration request")
			}
			return testhttp.JSON(200, `{"apiKey":"test","projectId":"sample","appId":"app","projectNumber":"12","messagingSenderId":"12","storageBucket":"sample"}`)
		case "/v2/projects/sample/config":
			return testhttp.JSON(200, `{"authorizedDomains":["EXAMPLE.org."],"signIn":{"email":{"enabled":true}}}`)
		case "/v2/projects/sample/defaultSupportedIdpConfigs/google.com":
			if !enabled {
				return testhttp.JSON(200, `{"enabled":false}`)
			}
			return testhttp.JSON(200, `{"enabled":true,"name":"projects/sample/defaultSupportedIdpConfigs/google.com","clientId":"test"}`)
		case "/v1/accounts:createAuthUri":
			if r.Header.Get("Authorization") != "" || r.Header.Get("Origin") != "https://example.org" || r.Header.Get("Referer") != "https://example.org/" || r.URL.Query().Get("key") != "test" || body["continueUri"] != "https://example.org/entry" || body["providerId"] != "google.com" {
				t.Fatal("incorrect browser request")
			}
			return testhttp.JSON(200, `{"providerId":"google.com","sessionId":"session","authUri":"https://example.org"}`)
		case "/v1/projects/sample/accounts:lookup":
			ids, _ := body["localId"].([]any)
			if len(ids) != 1 || ids[0] != "myscoutee-operator-capability-test" {
				t.Fatal("unexpected lookup")
			}
			lookups++
			return testhttp.JSON(200, "{}")
		case "/v1/projects/sample/messages:send":
			msg := child(body, "message")
			if child(msg, "data")["operator_capability_test"] != "true" || child(msg, "notification")["title"] != "Test" {
				t.Fatal("unexpected test message")
			}
			destinations = append(destinations, field(msg, "token"))
			return testhttp.JSON(200, `{"name":"projects/sample/messages/1"}`)
		default:
			t.Fatal(r.URL.Path)
			return nil
		}
	})
	c := WebConfiguration{APIKey: " test ", AppID: "app", AuthDomain: "example.org", MessagingSenderID: "12", VAPIDKey: "invalid"}
	if err := f.SendTestMessage(t.Context(), c, "device", "", "Test"); err == nil || f.token != "" {
		t.Fatal("invalid VAPID key reached provider")
	}
	for _, change := range []func(*WebConfiguration){
		func(b *WebConfiguration) { b.AuthDomain = "other.org" },
		func(b *WebConfiguration) { b.AuthDomain = "." },
		func(b *WebConfiguration) { b.StorageBucket = "other" },
		func(b *WebConfiguration) { b.APIKey = "different" },
		func(b *WebConfiguration) { b.AppID = ".." },
		func(b *WebConfiguration) { b.MessagingSenderID = "34" },
	} {
		bad := c
		change(&bad)
		if err := f.TestAuthentication(t.Context(), bad); err != errFirebase {
			t.Fatal("accepted inconsistent configuration", err)
		}
	}
	enabled = false
	if err := f.TestAuthentication(t.Context(), c); err == nil {
		t.Fatal("accepted disabled Google provider")
	}
	enabled = true
	if err := f.TestAuthentication(t.Context(), c); err != nil || lookups != 1 {
		t.Fatal(lookups, err)
	}
	vapid, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	c.VAPIDKey = base64.RawURLEncoding.EncodeToString(vapid.PublicKey().Bytes())
	for _, extra := range []string{"device", "second"} {
		if err := f.SendTestMessage(t.Context(), c, " device ", extra, " Test "); err != nil {
			t.Fatal(err)
		}
	}
	if !slices.Equal(destinations, []string{"device", "device", "second"}) {
		t.Fatal(destinations)
	}
	checkVerifiedRevision(t, f, c)
	if lookups != 2 || !slices.Equal(destinations, []string{"device", "device", "second", "browser"}) {
		t.Fatal(lookups, destinations)
	}
}

func TestDeploymentFirebaseRevisionOverridesStartup(t *testing.T) {
	key := filepath.Join(t.TempDir(), "master")
	if err := os.WriteFile(key, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key)
	account := string(testAccount(t, "active"))
	document := func(tested int, swapped bool) bson.D {
		f := bson.M{"active": true, "publicClient": bson.M{"apiKey": "key", "authDomain": "app.test", "messagingSenderId": "1", "appId": "app", "vapidKey": "public"}, "projectId": "active", "revision": 2}
		for _, kind := range []string{"authentication", "messaging"} {
			env, err := (DeploymentSecrets{}).Encrypt("firebase-"+kind+"-credential", account)
			if err != nil {
				t.Fatal(err)
			}
			f[kind+"CredentialEnvelope"] = env
			f[kind+"TestedRevision"] = tested
		}
		if swapped {
			f["messagingCredentialEnvelope"] = f["authenticationCredentialEnvelope"]
		}
		return mt.Rows("deploymentConfigurations", bson.M{"firebase": f})
	}
	valid := document(2, false)
	inactive := mt.Rows("deploymentConfigurations")
	fixture := mt.New(t, inactive, inactive, document(1, false), valid, valid, valid, valid, document(2, true), mt.Failure(), inactive)
	c := &config.Runtime{}
	rt, err := NewDeploymentFirebaseRuntime(t.Context(), fixture.DB, nil, c)
	if err != nil || c.FirebaseEnabled() {
		t.Fatal("initial state", err)
	}
	rt.startup = &Firebase{Project: "startup"}
	if _, err := rt.Messaging(t.Context(), true); err == nil || len(fixture.Commands) != 1 {
		t.Fatal("demo queried credentials")
	}
	if p, err := rt.AuthenticationProject(t.Context(), false); err != nil || p != "startup" {
		t.Fatal(p, err)
	}
	if _, err := rt.Messaging(t.Context(), false); err == nil {
		t.Fatal("used startup instead of rejecting an untested revision")
	}
	if err := rt.Refresh(t.Context()); err != nil || !c.FirebaseEnabled() {
		t.Fatal("active configuration", err)
	}
	rt.authentication = runtimeClient{client: &Firebase{Project: "other"}, revision: 2}
	rt.messaging = runtimeClient{client: &Firebase{Project: "active"}, revision: 1}
	if p, err := rt.AuthenticationProject(t.Context(), false); err != nil || p != "active" {
		t.Fatal(p, err)
	}
	client, err := rt.Messaging(t.Context(), false)
	if err != nil || client.Project != "active" || rt.messaging.revision != 2 {
		t.Fatal("messaging", err)
	}
	if cached, err := rt.Messaging(t.Context(), false); err != nil || client != cached {
		t.Fatal("client cache", err)
	}
	if _, err := rt.Messaging(t.Context(), false); err == nil {
		t.Fatal("reused client after credential substitution")
	}
	if err := rt.Refresh(t.Context()); err == nil || c.FirebaseEnabled() || rt.messaging.client != nil || rt.authentication.client != nil {
		t.Fatal("stale clients retained", err)
	}
	if actual, err := rt.Messaging(t.Context(), false); err != nil || actual != rt.startup {
		t.Fatal("fallback after deactivation", err)
	}
}

func TestFirebaseRuntimeRefusesUnavailableOrBrokenActiveCredentials(t *testing.T) {
	ctx := t.Context()
	c := &config.Runtime{StartupFirebase: true, FirebaseAccountPath: filepath.Join(t.TempDir(), "missing")}
	if rt, err := NewDeploymentFirebaseRuntime(ctx, nil, nil, c); !os.IsNotExist(err) || rt != nil {
		t.Fatal("missing startup account", err)
	}
	c.StartupFirebase = false
	key := filepath.Join(t.TempDir(), "key")
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key)
	if err := os.WriteFile(key, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	badAccount, err := (DeploymentSecrets{}).Encrypt("firebase-authentication-credential", "invalid")
	if err != nil {
		t.Fatal(err)
	}
	active := func(env any) bson.D {
		f := bson.M{"active": true, "projectId": "project", "revision": 2, "publicClient": bson.M{"apiKey": "key", "authDomain": "app.test", "messagingSenderId": "1", "appId": "app", "vapidKey": "public"}, "authenticationCredentialEnvelope": env, "authenticationTestedRevision": 2, "messagingCredentialEnvelope": bson.M{}, "messagingTestedRevision": 2}
		return mt.Rows("deploymentConfigurations", bson.M{"firebase": f})
	}
	empty := mt.Rows("deploymentConfigurations")
	fixture := mt.New(t, empty, empty, mt.Failure(), active("invalid"), active(badAccount))
	rt, err := NewDeploymentFirebaseRuntime(ctx, fixture.DB, &mongoconfig.Changes{}, c)
	if err != nil {
		t.Fatal(err)
	}
	if project, err := rt.AuthenticationProject(ctx, false); err == nil || project != "" {
		t.Fatal("missing startup client")
	}
	rt.startup = &Firebase{Project: "fallback"}
	for _, name := range []string{"storage failure", "malformed envelope", "invalid account"} {
		if project, err := rt.AuthenticationProject(ctx, false); err == nil || project != "" || rt.authentication.client != nil {
			t.Error(name, project, err)
		}
	}
}

func TestFirebaseCapabilityRefusesIncompleteProviderResponses(t *testing.T) {
	web := `{"apiKey":"key","projectId":"sample","appId":"app","projectNumber":"12","messagingSenderId":"12"}`
	auth := `{"authorizedDomains":[null,"other","example.org"],"signIn":{"email":{"enabled":true}}}`
	google := `{"enabled":true,"clientId":"id","name":"projects/sample/defaultSupportedIdpConfigs/google.com"}`
	var replies []string
	f := firebaseTransport(t, func(r *http.Request, _ record) *http.Response {
		if len(replies) == 0 {
			t.Fatal("unexpected request", r.URL.Path)
		}
		next := replies[0]
		replies = replies[1:]
		if next == "" {
			return testhttp.JSON(503, "{}")
		}
		return testhttp.JSON(200, next)
	})
	c := WebConfiguration{APIKey: "key", AuthDomain: "example.org", AppID: "app", MessagingSenderID: "12", StorageBucket: "optional"}
	for _, change := range []func(*WebConfiguration){
		func(v *WebConfiguration) { v.APIKey = "" }, func(v *WebConfiguration) { v.AuthDomain = "" }, func(v *WebConfiguration) { v.MessagingSenderID = "" }, func(v *WebConfiguration) { v.AppID = "" }, func(v *WebConfiguration) { v.AppID = "." },
	} {
		bad := c
		change(&bad)
		if err := f.TestAuthentication(t.Context(), bad); err != errFirebase {
			t.Fatal("accepted incomplete client")
		}
	}
	for _, replies = range [][]string{
		{""}, {web, ""}, {web, `{"authorizedDomains":["example.org"]}`},
		{web, auth, ""}, {web, auth, `{"enabled":true}`}, {web, auth, `{"enabled":true,"clientId":"id","name":"other"}`},
		{web, auth, google, ""}, {web, auth, google, `{"providerId":"other"}`}, {web, auth, google, `{"providerId":"google.com"}`}, {web, auth, google, `{"providerId":"google.com","authUri":"uri"}`},
	} {
		if err := f.TestAuthentication(t.Context(), c); err != errFirebase || len(replies) != 0 {
			t.Fatal("incorrect auth failure boundary", err, len(replies))
		}
	}
	vapid, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	c.VAPIDKey = base64.RawURLEncoding.EncodeToString(vapid.PublicKey().Bytes())
	for _, replies = range [][]string{{""}, {web, ""}} {
		if err := f.SendTestMessage(t.Context(), c, "device", "", "title"); err != errFirebase || len(replies) != 0 {
			t.Fatal("incorrect messaging failure boundary", err)
		}
	}
	if f.SendTestMessage(t.Context(), c, " ", "", "title") == nil || f.SendTestMessage(t.Context(), c, "device", "", " ") == nil {
		t.Fatal("accepted empty test message")
	}
	c.VAPIDKey = "%"
	if f.SendTestMessage(t.Context(), c, "device", "", "title") == nil {
		t.Fatal("invalid VAPID encoding")
	}
}

func checkVerifiedRevision(t *testing.T, client *Firebase, web WebConfiguration) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "master")
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", path)
	if err := os.WriteFile(path, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	f := bson.M{"projectId": "sample", "revision": 2, "publicClient": bson.M{"apiKey": web.APIKey, "appId": web.AppID, "authDomain": web.AuthDomain, "messagingSenderId": web.MessagingSenderID, "vapidKey": web.VAPIDKey}}
	for _, kind := range []string{"authentication", "messaging"} {
		check := ConfigurationTest{Kind: "FIREBASE_" + strings.ToUpper(kind), Token: " browser ", Revision: new(int64(2)), AppID: "app"}
		field := kind + "CredentialEnvelope"
		create := func(project string, raw []byte) (*Firebase, error) {
			if project != "sample" || string(raw) != kind {
				t.Fatal("unexpected credential")
			}
			return client, nil
		}
		f[field] = bson.M{}
		if result, save := check.check(t.Context(), f, "Test", "before", false, create); !save || result["success"] != false {
			t.Fatal(result)
		}
		env, err := (DeploymentSecrets{}).Encrypt("firebase-"+kind+"-credential", kind)
		if err != nil {
			t.Fatal(err)
		}
		f[field] = bson.M{"algorithm": env.Algorithm, "keyId": env.KeyID, "nonce": env.Nonce, "ciphertext": env.Ciphertext}
		if _, ok := FirebaseClient(f); ok {
			t.Fatal("accepted untested configuration")
		}
		result, save := check.check(t.Context(), f, "Test", "now", false, create)
		if !save || result["success"] != true || result["message"] != "operator.configuration.firebase.test."+kind+".success" || f[kind+"TestedRevision"] != int64(2) || f[kind+"TestedAt"] != "now" {
			t.Fatal(result)
		}
	}
	if _, ok := FirebaseClient(f); !ok {
		t.Fatal("both tests succeeded")
	}
	delete(f, "messagingCredentialEnvelope")
	if _, ok := FirebaseClient(f); ok {
		t.Fatal("accepted missing messaging credentials")
	}
}
