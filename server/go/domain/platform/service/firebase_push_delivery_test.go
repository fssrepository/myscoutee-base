package service

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

func testAccount(t *testing.T, project string) []byte {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(record{"type": "service_account", "project_id": project, "client_email": "sender@example.invalid", "private_key_id": "test", "private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func firebaseTransport(t *testing.T, serve func(*http.Request, record) *http.Response) *Firebase {
	t.Helper()
	f, err := NewFirebase("sample", testAccount(t, "sample"))
	if err != nil {
		t.Fatal(err)
	}
	grants := 0
	f.client.Transport = testhttp.Transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() == oauthEndpoint {
			grants++
			if grants != 1 || r.Method != "POST" || r.FormValue("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" || strings.Count(r.FormValue("assertion"), ".") != 2 {
				t.Fatal("unexpected OAuth exchange")
			}
			return testhttp.JSON(200, `{"access_token":"local","expires_in":3600}`), nil
		}
		if r.URL.Path != "/v1/accounts:createAuthUri" && r.Header.Get("Authorization") != "Bearer local" {
			t.Fatal("missing bearer")
		}
		var body record
		if r.Method == "POST" {
			if r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(r.Body).Decode(&body) != nil {
				t.Fatal("expected JSON request")
			}
		}
		return serve(r, body), nil
	})
	return f
}

func TestFirebaseAccountAndStartupProject(t *testing.T) {
	raw := testAccount(t, "sample")
	for _, id := range []string{"foreign", "../sample", "."} {
		if _, err := NewFirebase(id, raw); err != errFirebase {
			t.Fatalf("accepted project %q", id)
		}
	}
	for _, invalid := range []string{`{}`, `{"type":"service_account","client_email":"a","private_key":"invalid"}`} {
		if _, err := NewFirebase("sample", []byte(invalid)); err != errFirebase {
			t.Fatal("invalid credentials")
		}
	}
	c := &config.Runtime{FirebaseAccountPath: filepath.Join(t.TempDir(), "service.json")}
	if client, err := StartupClient(c); client != nil || err != nil {
		t.Fatal("read account when disabled")
	}
	c.StartupFirebase = true
	if _, err := StartupClient(c); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if err := os.WriteFile(c.FirebaseAccountPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if client, err := StartupClient(c); err != nil || client.Project != "sample" {
		t.Fatal("startup project", err)
	}
}

func TestFirebaseAppleAndWebDelivery(t *testing.T) {
	var sent []record
	f := firebaseTransport(t, func(r *http.Request, body record) *http.Response {
		if r.Method != "POST" || r.URL.String() != "https://fcm.googleapis.com/v1/projects/sample/messages:send" {
			t.Fatal(r.URL.Path)
		}
		msg := child(body, "message")
		sent = append(sent, msg)
		if msg["token"] == "expired" {
			return testhttp.JSON(404, `{"error":{"details":[{},{"errorCode":"UNREGISTERED"}]}}`)
		}
		return testhttp.JSON(200, `{"name":"projects/sample/messages/1"}`)
	})
	p := &api.WebPush{Title: "Message", Body: "Hello, Zoë!", Link: "/game", Urgency: "high"}
	for _, tokens := range [][]string{nil, {"ios:phone", "play"}, {"play", "ios:phone"}, {"hms:phone"}, {"ios:"}, make([]string, 501)} {
		if _, err := f.SendMulticast(t.Context(), api.PushMulticast{Tokens: tokens, WebPush: p}); err == nil {
			t.Fatal("accepted invalid batch")
		}
	}
	if len(sent) != 0 || f.token != "" {
		t.Fatal("contacted provider for invalid batch")
	}
	for _, addr := range []string{"ios:iphone", "play"} {
		batch, err := f.SendMulticast(t.Context(), api.PushMulticast{Tokens: []string{addr}, WebPush: p, Data: map[string]string{"url": "/game"}})
		if err != nil || batch.SuccessCount != 1 || !batch.Responses[0].Successful {
			t.Fatal(batch, err)
		}
	}
	apple, web := sent[0], sent[1]
	apns := child(apple, "apns")
	headers := child(apns, "headers")
	aps := child(child(apns, "payload"), "aps")
	alert := child(aps, "alert")
	if apple["token"] != "iphone" || child(apple, "data")["url"] != "/game" || headers["apns-push-type"] != "alert" || headers["apns-priority"] != "10" || aps["sound"] != "default" || alert["title"] != p.Title || alert["body"] != p.Body || apple["webpush"] != nil {
		t.Fatal(apple)
	}
	push := child(web, "webpush")
	if web["token"] != "play" || web["apns"] != nil || child(push, "notification")["body"] != p.Body || child(push, "headers")["Urgency"] != "high" || child(push, "fcm_options")["link"] != "/game" {
		t.Fatal(web)
	}
	outcome, err := f.SendAll(t.Context(), []api.PushMessage{{Token: "expired", WebPush: p}, {Topic: "/topics/game", WebPush: p}})
	if err != nil || outcome.SuccessCount != 1 || outcome.FailureCount != 1 || outcome.Responses[0].ErrorCode != "UNREGISTERED" || !outcome.Responses[1].Successful || sent[3]["topic"] != "game" || sent[3]["token"] != nil {
		t.Fatal(outcome, err)
	}
}

func TestFirebaseRefusesAmbiguousDeliveryResults(t *testing.T) {
	var next *http.Response
	f := firebaseTransport(t, func(*http.Request, record) *http.Response { return next })
	plain := testhttp.JSON(200, `{"name":"projects/sample/messages/1"}`)
	plain.Header.Set("Content-Type", "text/html")
	for _, next = range []*http.Response{plain, testhttp.JSON(500, `{"error":{"message":"private token"}}`), testhttp.JSON(200, `{"name":"projects/other/messages/1"}`), testhttp.JSON(200, strings.Repeat(" ", 65536)+"{}"), testhttp.JSON(200, "null")} {
		if _, err := f.SendAll(t.Context(), []api.PushMessage{{Token: "phone", WebPush: &api.WebPush{}}}); err != errFirebase {
			t.Fatal("unexpected delivery result", err)
		}
	}
}
