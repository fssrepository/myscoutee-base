package transport

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	access "github.com/fssrepository/myscoutee-base/server/go/domain/access/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestDeviceBrokerRejectsUnboundDerivations(t *testing.T) {
	token := delegationKeys(t)
	signer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	broker, err := signer.deviceBroker()
	if err != nil {
		t.Fatal(err)
	}
	op := Operation{Audience: access.Audience("chat"), Method: "POST", Path: devicePath}
	actor := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "u", Authorities: []string{"U"}}}
	proof, err := signer.issue(actor, support.Real, op, []byte("nonce"))
	if err != nil {
		t.Fatal(err)
	}
	q := DelegationRequest{&proof, deviceOperation(Register), bodyDigest(nil)}
	request := func(payload any) *http.Request {
		r := accountRequest(t, Delegation, token, payload)
		r.Header.Set(parentPath, devicePath)
		r.Header.Set(parentNonce, "nonce")
		return r
	}
	var grant derived
	if w := accountStatus(t, broker, request(q), 200); json.Unmarshal(w.Body.Bytes(), &grant) != nil || grant.Token == "" {
		t.Fatal("no delegated grant")
	}
	op.Method = "DELETE"
	removal, err := signer.issue(actor, support.Real, op, []byte("nonce"))
	if err != nil {
		t.Fatal(err)
	}
	remove := DelegationRequest{&removal, deviceOperation(Remove), bodyDigest(nil)}
	accountStatus(t, broker, request(remove), 200)
	signer.key = failedSigner{signer.key}
	unavailable, err := signer.deviceBroker()
	if err != nil {
		t.Fatal(err)
	}
	accountStatus(t, unavailable, request(remove), 403)
	wrong := request(q)
	wrong.Method = "GET"
	accountStatus(t, broker, wrong, 400)
	accountStatus(t, broker, request(strings.Repeat("x", MaxRequest)), 400)
	accountStatus(t, broker, request("broken"), 400)
	accountStatus(t, broker, request(DelegationRequest{}), 400)
	wrong = request(q)
	wrong.Header.Set(parentPath, "/elsewhere")
	accountStatus(t, broker, wrong, 403)
	wrong = request(q)
	wrong.Header.Set(parentNonce, "another")
	accountStatus(t, broker, wrong, 403)
	other := q
	other.Operation = deviceOperation(Current)
	accountStatus(t, broker, request(other), 403)
	policy := signer.clients["chat"]
	policy.Operations = nil
	signer.clients["chat"] = policy
	accountStatus(t, broker, request(q), 403)
	policy.Operations = []Operation{q.Operation}
	policy.Audiences = nil
	signer.clients["chat"] = policy
	accountStatus(t, broker, request(q), 403)
}

func TestRemoteDeviceRequiresCompletedReceipt(t *testing.T) {
	token := strings.Repeat("x", 43)
	for _, tc := range []struct {
		name, grant string
		status      int
		wantCalls   int
		remote      bool
	}{
		{"broker unavailable", "", 503, 1, true}, {"missing proof", "", 200, 1, false},
		{"oversized proof", strings.Repeat("x", 8193), 200, 1, false}, {"incomplete update", "proof", 200, 2, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			rt := testhttp.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == Delegation {
					w.WriteHeader(tc.status)
					json.NewEncoder(w).Encode(derived{tc.grant})
					return
				}
				if r.URL.Path != Register || r.Header.Get(actorHeader) != tc.grant {
					t.Error("wrong device request")
				}
				json.NewEncoder(w).Encode(support.Receipt{})
			}))
			c := accountClient(t, "https://accounts.test", token).WithTransport(rt)
			ctx := context.WithValue(t.Context(), deviceKey{}, parentProof{c, "parent", "nonce", devicePath})
			err := (RemoteDevices{c.For(false)}).Register(ctx, "u", "phone", "", "ios", nil)

			var remote *support.RemoteError
			if calls != tc.wantCalls || tc.remote && (!errors.As(err, &remote) || remote.Status != 503) || !tc.remote && !errors.Is(err, support.ErrInvalid) {
				t.Fatal(calls, err)
			}
		})
	}
	if err := (RemoteDevices{}).Remove(t.Context(), "profile", "phone", "push"); !errors.Is(err, support.ErrInvalid) {
		t.Fatal("missing delegation", err)
	}
	ctx := context.WithValue(t.Context(), deviceKey{}, parentProof{})
	for _, q := range []Device{
		{}, {UserID: "u", DeviceID: "phone", Platform: strings.Repeat("p", 513)},
		{UserID: "u", FirebaseToken: strings.Repeat("<", 8192)},
	} {
		if err := (RemoteDevices{}).send(ctx, Register, q); !errors.Is(err, support.ErrInvalid) {
			t.Fatal(err)
		}
	}
	ctx = context.WithValue(ctx, deviceKey{}, parentProof{token: strings.Repeat("x", MaxRequest)})
	if err := (RemoteDevices{}).Remove(ctx, "u", "phone", ""); !errors.Is(err, support.ErrInvalid) {
		t.Fatal(err)
	}
}

func TestDeviceOwnerRechecksProfileBeforeUpdate(t *testing.T) {
	token := delegationKeys(t)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_DEVICES_COMMAND_TOKEN", token)
	signer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	actor := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "u", Authorities: []string{"U"}}, User: bson.M{"accountUserId": "parent", "workspaceGroupId": "team"}}
	db := mt.New(t, mt.Rows("users"), mt.Rows("users", bson.M{}), mt.Rows("users", bson.M{"accountUserId": "other"}), mt.Rows("users", bson.M{"accountUserId": "parent"}), mt.Failure(), mt.Rows("users", actor.User), mt.Failure(), mt.Rows("users", actor.User), mt.Rows("users", bson.M{"_id": "u", "devices": bson.A{bson.M{"deviceId": "phone", "firebaseToken": "push"}}}), mt.Written(1))
	mux := http.NewServeMux()
	if err := RegisterDeviceOwner(mux, bootstrap.Databases{Real: db.DB}); err != nil {
		t.Fatal(err)
	}
	for _, q := range []Device{{}, {UserID: "u", DeviceID: "d", Platform: strings.Repeat("x", 513)}, {UserID: "u", DeviceID: "d", Platform: "ios"}, {UserID: "u", DeviceID: "d", Enabled: new(true)}} {
		accountStatus(t, mux, accountRequest(t, Remove, token, q), 400)
	}
	accountStatus(t, mux, accountRequest(t, Remove, token, "bad"), 400)
	accountStatus(t, mux, accountRequest(t, Remove, token, strings.Repeat("x", MaxDeviceRequest)), 400)
	request := func(user string) *http.Request {
		q := Device{UserID: user, DeviceID: "phone"}
		payload, err := json.Marshal(q)
		if err != nil {
			t.Fatal(err)
		}
		proof, err := signer.issue(actor, support.Real, deviceOperation(Register), payload)
		if err != nil {
			t.Fatal(err)
		}
		r := accountRequest(t, Register, token, q)
		r.Header.Set(actorHeader, proof)
		return r
	}
	accountStatus(t, mux, request("other"), 403)
	duplicate := request("u")
	duplicate.Header.Add(actorHeader, "second")
	accountStatus(t, mux, duplicate, 403)
	accountStatus(t, mux, accountRequest(t, Register, token, Device{UserID: "u", DeviceID: "d"}), 403)
	if len(db.Commands) != 0 {
		t.Fatal("unverified actor reached storage")
	}
	for i, status := range []int{403, 403, 403, 403, 503, 503} {
		accountStatus(t, mux, request("u"), status)
		if i < 5 && len(db.Commands) != i+1 {
			t.Fatal("unexpected write", i)
		}
	}
	accountStatus(t, mux, request("u"), 200)
	if len(db.Commands) != 10 {
		t.Fatal("wrong number of operations", len(db.Commands))
	}
}

func TestDeviceRemovalReceiptAndTransportFailure(t *testing.T) {
	if _, err := devicePayload(make(chan int), MaxRequest); err != support.ErrInvalid {
		t.Fatal(err)
	}
	token := strings.Repeat("x", 43)
	for _, status := range []int{200, 503} {
		c := accountClient(t, "https://accounts.test", token).WithTransport(testhttp.Transport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == Delegation {
				return testhttp.JSON(200, `{"token":"proof"}`), nil
			}
			if r.URL.Path != Remove || r.Header.Get(actorHeader) != "proof" {
				t.Fatal(r.URL.Path)
			}
			return testhttp.JSON(status, `{"completed":true}`), nil
		}))
		ctx := context.WithValue(t.Context(), deviceKey{}, parentProof{c, "parent", "nonce", devicePath})
		if err := (RemoteDevices{c.For(false)}).Remove(ctx, "u", "phone", ""); (err != nil) != (status == 503) {
			t.Fatal(status, err)
		}
	}
}

func TestDeviceOwnerUsesDelegatedDemoWorkspace(t *testing.T) {
	token := delegationKeys(t)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_DEVICES_COMMAND_TOKEN", token)
	signer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	actor := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "u", Authorities: []string{"U"}}, User: bson.M{"workspaceGroupId": "team"}}
	f := mt.New(t, mt.Rows("users", bson.M{"workspaceGroupId": "elsewhere"}), mt.Rows("users", actor.User), mt.Rows("users", bson.M{"_id": "u", "devices": bson.A{bson.M{"deviceId": "phone"}}}), mt.Written(1))
	mux := http.NewServeMux()
	if err := RegisterDeviceOwner(mux, bootstrap.Databases{Demo: f.DB}); err != nil {
		t.Fatal(err)
	}
	q := Device{UserID: "u", DeviceID: "phone"}
	raw, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	proof, err := signer.issue(actor, support.Demo, deviceOperation(Remove), raw)
	if err != nil {
		t.Fatal(err)
	}
	for i, want := range []int{403, 403, 200} {
		r := accountRequest(t, Remove, token, q)
		r.Header.Set(support.ModeHeader, string(support.Demo))
		r.Header.Set(actorHeader, proof)
		if i == 0 {
			r.Header.Set(actorHeader, "invalid")
		}
		accountStatus(t, mux, r, want)
	}
	if len(f.Commands) != 4 || f.Commands[3].Lookup("updates", "0", "u", "$set", "devices").Array().String() != "[]" {
		t.Fatal("wrong removal")
	}
}
