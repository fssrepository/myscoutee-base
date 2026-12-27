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
			return testhttp.JSON(200, `{"apiKey":"test","projectId":"sample","appId":"app","projectNumber":"12","messagingSenderId":"12"}`)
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
	if p, err := rt.AuthenticationProject(t.Context(), false); err != nil || p != "active" {
		t.Fatal(p, err)
	}
	client, err := rt.Messaging(t.Context(), false)
	if err != nil || client.Project != "active" {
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
