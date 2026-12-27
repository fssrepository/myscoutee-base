package transport

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	access "github.com/fssrepository/myscoutee-base/server/go/domain/access/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func delegationKeys(t *testing.T) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	public, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	private, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("x", 43)
	policy := map[string]ClientPolicy{"chat": {Token: token, Audiences: []string{access.Audience("chat")}, Operations: []Operation{deviceOperation(Register), deviceOperation(Remove)}}}
	raw, err := json.Marshal(policy)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MYSCOUTEE_DELEGATION_PUBLIC_KEY", base64.StdEncoding.EncodeToString(public))
	t.Setenv("MYSCOUTEE_DELEGATION_PRIVATE_KEY", base64.StdEncoding.EncodeToString(private))
	t.Setenv("MYSCOUTEE_DELEGATION_CLIENTS_JSON", string(raw))
	t.Setenv("MYSCOUTEE_DELEGATION_ALLOW_INSECURE_HTTP", "true")
	t.Setenv("MYSCOUTEE_DELEGATION_CLIENT_TOKEN", token)
	return token
}
func accountClient(t *testing.T, url, token string) *support.Client {
	t.Helper()
	client, err := support.NewClient(url, token, true, time.Second, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	return client
}
func TestDelegatedDevicesRoundTripAndWorkspaceRecheck(t *testing.T) {
	delegationKeys(t)
	t.Setenv("FIREBASE_ENABLED", "false")
	t.Setenv("AUTH_MAX_ACTIVE_SESSIONS", "2")
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_DEVICES_COMMAND_TOKEN", strings.Repeat("y", 43))
	profile := bson.M{"_id": "row", "userId": "profile", "accountUserId": "parent", "workspaceGroupId": "team"}
	old := bson.M{"_id": "row", "devices": bson.A{bson.M{"deviceId": "phone", "firebaseToken": "push"}}}
	real := mt.New(t, mt.Rows("deploymentConfigurations"))
	demo := mt.New(t, mt.Rows("users", profile), mt.Rows("users", profile), mt.Written(1), mt.Rows("users", profile), mt.Rows("users", old), mt.Written(1), mt.Rows("users", bson.M{"userId": "profile", "workspaceGroupId": "changed"}))
	db := bootstrap.Databases{Demo: demo.DB, Real: real.DB}
	auth, err := controller.NewAuth(t.Context(), db, nil)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	if err = RegisterDeviceOwner(mux, db); err != nil {
		t.Fatal(err)
	}
	owner, err := Owner(mux, auth)
	if err != nil {
		t.Fatal(err)
	}
	principal := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "profile", Email: "member@example.org", Authorities: []string{"U"}}, User: profile}
	// Start at the already authenticated account boundary. Everything from the
	// public exchange through the device owner is handled by the real handlers.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == devicePath {
			r = service.WithDelegatedActor(r, principal)
		}
		owner.ServeHTTP(w, r)
	}))
	defer srv.Close()
	t.Setenv("MYSCOUTEE_DELEGATION_URL", srv.URL)
	devices := RemoteDevices{accountClient(t, srv.URL, strings.Repeat("y", 43)).For(true)}
	consumer, err := Consumer(t.Context(), "chat", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/privacy/active" {
			w.WriteHeader(204)
			return
		}
		p, err := (service.Accounts{}).Identify(r)
		if err != nil || p == nil || p.UserID != "profile" || p.User["accountUserId"] != "parent" || p.User["workspaceGroupId"] != "team" {
			t.Error("delegated identity missing")
			w.WriteHeader(500)
			return
		}
		switch r.Method {
		case "POST":
			err = devices.Register(r.Context(), p.UserID, "phone", "push", "android", nil)
		case "DELETE":
			err = devices.Remove(r.Context(), p.UserID, "phone", "push")
		}
		if err != nil {
			var remote *support.RemoteError
			if errors.As(err, &remote) && remote.Status == 403 {
				w.WriteHeader(403)
				return
			}
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(204)
	}))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, path string
		want         int
	}{
		{"GET", "/privacy/active", 204}, {"POST", devicePath + "?scope=one", 204}, {"DELETE", devicePath, 204}, {"POST", devicePath, 403},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Header.Set("X-App-Session-Kind", "demo")
		w := httptest.NewRecorder()
		consumer.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("%s %s got %d", tc.method, tc.path, w.Code)
		}
	}
	srv.Close()
	if len(real.Commands) != 1 || len(demo.Commands) != 7 {
		t.Fatal("device command escaped demo mode", len(real.Commands), len(demo.Commands))
	}
	if demo.Commands[2].Lookup("updates", "0", "u", "$set", "devices", "0", "firebaseToken").StringValue() != "push" {
		t.Fatal("missing registration")
	}
	list, err := demo.Commands[5].Lookup("updates", "0", "u", "$set", "devices").Array().Values()
	if err != nil || len(list) != 0 {
		t.Fatal("device not removed")
	}
	if err = devices.Remove(t.Context(), "profile", "phone", "push"); !errors.Is(err, support.ErrInvalid) {
		t.Fatal("no delegation", err)
	}
}
func TestActorDelegationBindsOperationBodyAndRealm(t *testing.T) {
	delegationKeys(t)
	issuer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	p := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "member", Authorities: []string{"U", "O"}}}
	op := deviceOperation(Register)
	body := []byte("original")
	token, err := issuer.issue(p, support.Real, op, body)
	if err != nil {
		t.Fatal(err)
	}
	claims, err := issuer.verify(token, support.Real, op, body)
	if err != nil || claims.Subject != "member" || claims.Expires-claims.Issued != 30 || !slices.Equal(claims.Authorities, p.Authorities) {
		t.Fatal(claims, err)
	}
	for _, tc := range []struct {
		name      string
		mode      support.Mode
		operation Operation
		body      []byte
	}{
		{"different body", support.Real, op, []byte("other")}, {"different operation", support.Real, deviceOperation(Remove), body}, {"different realm", support.Demo, op, body},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := issuer.verify(token, tc.mode, tc.operation, tc.body); !errors.Is(err, support.ErrInvalid) {
				t.Fatal("accepted out-of-scope authorization")
			}
		})
	}
}
func TestAccountServicesOverLocalTransport(t *testing.T) {
	token := strings.Repeat("z", 43)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_CONSENTS_COMMAND_TOKEN", token)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_NOTIFICATIONS_COMMAND_TOKEN", token)
	row := bson.M{"_id": "row", "userId": "u", "name": "Ada", "images": bson.A{"", "photo"}, "notificationPreferences": bson.M{"muted": true}, "locationCoordinates": bson.M{"latitude": 1.0, "longitude": 2}, "devices": bson.A{bson.M{"deviceId": "phone", "firebaseToken": "token", "platform": "ios-native", "notificationsEnabled": true}}}
	users := mt.Rows("users", row)
	consent := mt.Rows("privacyConsents", bson.M{"_id": "old", "revisionId": "earlier", "userId": "u"})
	real := mt.New(t, mt.Rows("privacyConsents"), consent, mt.Rows("privacyConsents"), mt.Written(1))
	demo := mt.New(t, users, users, users, mt.Written(1), mt.Written(1), users, mt.Written(1))
	mux := http.NewServeMux()
	db := bootstrap.Databases{Real: real.DB, Demo: demo.DB}
	if err := RegisterConsents(mux, db); err != nil {
		t.Fatal(err)
	}
	if err := RegisterNotifications(mux, db); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(mux)
	defer srv.Close()
	c := accountClient(t, srv.URL, token)
	ctx := t.Context()
	consents := RemoteConsents{c.For(false)}
	latest, err := consents.ForRevisionOrLatest(ctx, "u", "new")
	if err != nil || latest == nil || latest.RevisionID != "earlier" {
		t.Fatal(latest, err)
	}
	saved, err := consents.Record(ctx, "u", "new", 3, []string{"optional"}, "settings")
	if err != nil || saved == nil || *saved.RevisionVersion != 3 || saved.UserID != "u" || saved.AcceptedAtISO == "" || saved.ID == "old" {
		t.Fatal(saved, err)
	}
	if _, err = consents.Record(ctx, "", "new", 3, nil, "settings"); err == nil {
		t.Fatal("missing user")
	}
	n := RemoteNotifications{c.For(true)}
	recipients, err := n.Recipients(ctx, []string{"u"})
	if err != nil || len(recipients) != 1 || !recipients[0].HasDeliveryLocation || len(recipients[0].Devices) != 1 || recipients[0].Devices[0].Token != "ios:token" {
		t.Fatal(recipients, err)
	}
	senders, err := n.Senders(ctx, []string{"u"})
	if err != nil || len(senders) != 1 || senders[0].AvatarURL != "photo" {
		t.Fatal(senders, err)
	}
	if ok, err := n.Muted(ctx, "u"); !ok || err != nil {
		t.Fatal(ok, err)
	}
	if err = n.SetMuted(ctx, "u", false); err != nil {
		t.Fatal(err)
	}
	if err = n.IncrementUnreadCounter(ctx, "u", -1); err != nil {
		t.Fatal(err)
	}
	cleanup, err := n.RemoveInvalidPushTokens(ctx, []string{"u"}, map[string]bool{"ios:token": true})
	if err != nil || cleanup == nil || cleanup.RemovedTokens != 1 || cleanup.ChangedUsers != 1 {
		t.Fatal(cleanup, err)
	}
	srv.Close()
	if len(real.Commands) != 4 || len(demo.Commands) != 7 || demo.Commands[4].Lookup("updates", "0", "u", "$inc", "activities.notifications").AsInt64() != -1 {
		t.Fatal("wrong DB or delta")
	}
}
