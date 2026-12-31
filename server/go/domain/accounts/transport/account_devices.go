package transport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	access "github.com/fssrepository/myscoutee-base/server/go/domain/access/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

var AccountDevices = support.Binding{Name: "account-devices", Credential: "COMMAND_TOKEN"}

const devicePath = "/activities/chats/devices"
const actorHeader = "X-MyScoutee-Actor-Delegation"
const parentNonce = "X-MyScoutee-Parent-Nonce"
const parentPath = "X-MyScoutee-Parent-Path"

type deviceKey struct{}
type parentProof struct {
	client             *support.Client
	token, nonce, path string
}
type derived struct {
	Token string `json:"token"`
}

func deviceOperation(path string) Operation {
	return Operation{Audience: DeviceAudience, Method: "POST", Path: path}
}

// Only the device route passes its already verified public delegation on to the broker.
func (i Issuer) deviceBroker() (http.Handler, error) {
	callers := map[string]string{}
	for name, policy := range i.clients {
		callers[name] = policy.Token
	}
	return support.Internal(callers, Derive, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := support.Verified(r.Context())
		policy := i.clients[p.Caller]
		var q DelegationRequest
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxRequest))
		if r.Method != "POST" || err != nil || json.Unmarshal(body, &q) != nil || !q.Valid() {
			w.WriteHeader(400)
			return
		}
		op := q.Operation
		target := r.Header.Get(parentPath)
		path, _, _ := strings.Cut(target, "?")
		audience := access.Audience(p.Caller)
		if path != devicePath || (op != deviceOperation(Register) && op != deviceOperation(Remove)) || !slices.Contains(policy.Operations, op) || !slices.Contains(policy.Audiences, audience) {
			w.WriteHeader(403)
			return
		}
		method := "POST"
		if op.Path == Remove {
			method = "DELETE"
		}
		c, err := i.verify(*q.Parent, p.Mode, Operation{Audience: audience, Method: method, Path: target}, []byte(r.Header.Get(parentNonce)))
		if err != nil {
			w.WriteHeader(403)
			return
		}
		token, err := i.encode(c, time.Now().Unix(), op, q.BodyDigest)
		if err != nil {
			w.WriteHeader(403)
			return
		}
		bootstrap.JSON(w, 200, derived{token})
	}))
}

type RemoteDevices struct{ support.Remote }

func (d RemoteDevices) Register(ctx context.Context, user, id, token, platform string, enabled *bool) error {
	return d.send(ctx, Register, Device{user, id, token, platform, enabled})
}
func (d RemoteDevices) Remove(ctx context.Context, user, id, token string) error {
	return d.send(ctx, Remove, Device{UserID: user, DeviceID: id, FirebaseToken: token})
}
func devicePayload(value any, limit int) ([]byte, error) {
	data, err := json.Marshal(value)
	if err != nil || len(data) > limit {
		return nil, support.ErrInvalid
	}
	return data, nil
}

func (d RemoteDevices) send(ctx context.Context, path string, q Device) error {
	proof, ok := ctx.Value(deviceKey{}).(parentProof)
	body, err := devicePayload(q, MaxDeviceRequest)
	if err != nil || !ok || !q.Valid() || util.Length(q.Platform) > 512 {
		return support.ErrInvalid
	}
	data, err := devicePayload(DelegationRequest{Parent: &proof.token, Operation: deviceOperation(path), BodyDigest: bodyDigest(body)}, MaxRequest)
	if err != nil {
		return support.ErrInvalid
	}
	var grant derived
	if err = proof.client.Exchange(ctx, support.Call{Path: Delegation, Operation: Derive, Mode: d.Mode, Body: data, Headers: http.Header{parentNonce: {proof.nonce}, parentPath: {proof.path}}, MaxResponse: MaxResponse}, &grant); err != nil {
		return err
	}
	if grant.Token == "" || len(grant.Token) > 8192 {
		return support.ErrInvalid
	}
	var receipt support.Receipt
	if err = d.Client.Exchange(ctx, support.Call{Path: path, Operation: DeviceAudience, Mode: d.Mode, Body: body, Headers: http.Header{actorHeader: {grant.Token}}, MaxResponse: MaxResponse}, &receipt); err != nil {
		return err
	}
	if !receipt.Completed {
		return support.ErrInvalid
	}
	return nil
}

func RegisterDeviceOwner(mux *http.ServeMux, db bootstrap.Databases) error {
	verifier, err := NewVerifier()
	if err != nil {
		return err
	}
	for _, path := range []string{Register, Remove} {
		handler, err := AccountDevices.Protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			reject := func(status int, code string) { bootstrap.JSON(w, status, map[string]string{"code": code}) }
			p, _ := support.Verified(r.Context())
			payload, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxDeviceRequest))
			var q Device
			if err != nil || json.Unmarshal(payload, &q) != nil || !q.Valid() || util.Length(q.Platform) > 512 || path == Remove && (q.Platform != "" || q.Enabled != nil) {
				reject(400, "INVALID_REQUEST")
				return
			}
			claims, err := verifier.verify(r.Header.Get(actorHeader), p.Mode, deviceOperation(path), payload)
			if len(r.Header.Values(actorHeader)) != 1 || err != nil || claims.Subject != q.UserID {
				reject(403, "INVALID_DELEGATION")
				return
			}
			database := db.Real
			if p.Mode == support.Demo {
				database = db.Demo
			}
			var profile bson.M
			err = database.Collection("users").FindOne(r.Context(), bson.M{"userId": q.UserID}, options.FindOne().SetProjection(bson.M{"accountUserId": 1, "workspaceGroupId": 1})).Decode(&profile)
			account, hasAccount := profile["accountUserId"].(string)
			workspace, hasWorkspace := profile["workspaceGroupId"].(string)
			if errors.Is(err, mongo.ErrNoDocuments) || err == nil && (hasAccount != *claims.HasAccount || account != *claims.Account || hasWorkspace != *claims.HasWorkspace || workspace != *claims.Workspace) {
				reject(403, "INVALID_DELEGATION")
				return
			}
			if err == nil {
				devices := service.Devices{DB: database}
				if path == Remove {
					err = devices.Remove(r.Context(), q.UserID, q.DeviceID, q.FirebaseToken)
				} else {
					err = devices.Register(r.Context(), q.UserID, q.DeviceID, q.FirebaseToken, q.Platform, q.Enabled)
				}
			}
			if err != nil {
				reject(503, "DEVICE_UPDATE_UNAVAILABLE")
				return
			}
			bootstrap.JSON(w, 200, support.Receipt{Completed: true})
		}))
		if err != nil {
			return err
		}
		mux.Handle("POST "+path, handler)
	}
	return nil
}
