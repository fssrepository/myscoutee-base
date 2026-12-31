package service

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
)

const oauthEndpoint = "https://oauth2.googleapis.com/token"

var errFirebase = errors.New("Firebase capability request failed")

type Firebase struct {
	Project      string
	email, keyID string
	key          crypto.Signer
	client       *http.Client
	mu           sync.Mutex
	token        string
	expires      time.Time
}

func StartupClient(c *config.Runtime) (*Firebase, error) {
	if !c.StartupFirebase {
		return nil, nil
	}
	raw, err := os.ReadFile(c.FirebaseAccountPath)
	if err != nil {
		return nil, err
	}
	defer clear(raw)
	return NewFirebase("", raw)
}

func NewFirebase(project string, raw []byte) (*Firebase, error) {
	var a struct {
		Type    string
		Project string `json:"project_id"`
		Key     string `json:"private_key"`
		KeyID   string `json:"private_key_id"`
		Email   string `json:"client_email"`
	}
	if json.Unmarshal(raw, &a) != nil || a.Type != "service_account" || a.Email == "" {
		return nil, errFirebase
	}
	project = strings.TrimSpace(project)
	if project == "" {
		project = strings.TrimSpace(a.Project)
	}
	if project == "" || strings.ContainsAny(project, "/\\?#") || project == ".." || project == "." || a.Project != "" && project != strings.TrimSpace(a.Project) {
		return nil, errFirebase
	}
	block, _ := pem.Decode([]byte(a.Key))
	if block == nil {
		return nil, errFirebase
	}
	defer clear(block.Bytes)
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, ok := k.(*rsa.PrivateKey)
	if err != nil || !ok {
		return nil, errFirebase
	}
	client := &http.Client{Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext, IdleConnTimeout: 90 * time.Second}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &Firebase{Project: project, email: a.Email, keyID: a.KeyID, key: key, client: client}, nil
}

type record = map[string]any

func field(v record, k string) string { s, _ := v[k].(string); return strings.TrimSpace(s) }
func child(v record, k string) record { row, _ := v[k].(record); return row }
func (f *Firebase) access(ctx context.Context) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if time.Now().Before(f.expires) {
		return f.token, nil
	}
	encode := func(v record) string { b, _ := json.Marshal(v); return base64.RawURLEncoding.EncodeToString(b) }
	now := time.Now().Unix()
	message := encode(record{"alg": "RS256", "typ": "JWT", "kid": f.keyID}) + "." + encode(record{"iss": f.email, "scope": "https://www.googleapis.com/auth/cloud-platform", "aud": oauthEndpoint, "iat": now, "exp": now + 3600})
	digest := sha256.Sum256([]byte(message))
	sig, err := f.key.Sign(rand.Reader, digest[:], crypto.SHA256)
	if err != nil {
		return "", errFirebase
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {message + "." + base64.RawURLEncoding.EncodeToString(sig)}}
	return f.exchangeToken(ctx, oauthEndpoint, form)
}

// The caller holds f.mu until the token and expiry are updated together.
func (f *Firebase) exchangeToken(ctx context.Context, endpoint string, form url.Values) (string, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", errFirebase
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := f.exchange(req)
	if err != nil || field(res, "access_token") == "" {
		return "", errFirebase
	}
	f.token = field(res, "access_token")
	ttl, _ := res["expires_in"].(float64)
	f.expires = time.Now().Add(time.Duration(min(ttl, 3600)-60) * time.Second)
	return f.token, nil
}

type deliveryError string

func (e deliveryError) Error() string { return "Firebase delivery failed" }
func (f *Firebase) exchange(req *http.Request) (record, error) {
	res, err := f.client.Do(req)
	if err != nil {
		return nil, errFirebase
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 65537))
	var row record
	if err != nil || len(raw) > 65536 || !strings.HasPrefix(strings.ToLower(res.Header.Get("Content-Type")), "application/json") || json.Unmarshal(raw, &row) != nil || row == nil {
		return nil, errFirebase
	}
	if res.StatusCode/100 != 2 {
		details, _ := child(row, "error")["details"].([]any)
		for _, v := range details {
			d, _ := v.(record)
			if code := field(d, "errorCode"); code != "" {
				return nil, deliveryError(code)
			}
		}
		return nil, errFirebase
	}
	return row, nil
}

func (f *Firebase) call(ctx context.Context, endpoint string, body record, origin string) (record, error) {
	method := "GET"
	var data []byte
	if body != nil {
		method = "POST"
		data, _ = json.Marshal(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, bytes.NewReader(data))
	if err != nil {
		return nil, errFirebase
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
		req.Header.Set("Referer", origin+"/")
	} else {
		token, err := f.access(ctx)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	return f.exchange(req)
}

func (f *Firebase) send(ctx context.Context, message record) (string, error) {
	res, err := f.call(ctx, "https://fcm.googleapis.com/v1/projects/"+url.PathEscape(f.Project)+"/messages:send", record{"message": message}, "")
	if err != nil {
		return "", err
	}
	name := field(res, "name")
	if !strings.HasPrefix(name, "projects/"+f.Project+"/messages/") {
		return "", errFirebase
	}
	return name, nil
}

func (f *Firebase) Send(ctx context.Context, msg api.PushMessage) error {
	p := msg.WebPush
	if p == nil || (msg.Topic == "") == (msg.Token == "") {
		return errFirebase
	}
	if token, ios := strings.CutPrefix(msg.Token, "ios:"); ios {
		if strings.TrimSpace(token) == "" {
			return errFirebase
		}
		_, err := f.send(ctx, appleAlert(msg, token))
		return err
	}
	if strings.HasPrefix(msg.Token, "hms:") {
		return errFirebase
	}
	value := record{"data": msg.Data, "webpush": record{"headers": record{"Urgency": p.Urgency}, "data": msg.Data, "fcm_options": record{"link": p.Link}, "notification": record{"title": p.Title, "body": p.Body, "icon": p.Icon, "badge": p.Badge, "tag": p.Tag, "timestamp": p.TimestampMillis}}}
	if msg.Token != "" {
		value["token"] = msg.Token
	} else {
		value["topic"] = strings.TrimPrefix(msg.Topic, "/topics/")
	}
	_, err := f.send(ctx, value)
	return err
}

func (f *Firebase) SendAll(ctx context.Context, messages []api.PushMessage) (api.FirebaseBatchSendResult, error) {
	var result api.FirebaseBatchSendResult
	if len(messages) == 0 || len(messages) > 500 {
		return result, errFirebase
	}
	for _, message := range messages {
		err := f.Send(ctx, message)
		r := api.FirebaseTokenSendResult{Successful: err == nil}
		if err == nil {
			result.SuccessCount++
		} else {
			var code deliveryError
			if !errors.As(err, &code) {
				return result, err
			}
			r.ErrorCode = string(code)
			result.FailureCount++
		}
		result.Responses = append(result.Responses, r)
	}
	return result, nil
}

func (f *Firebase) SendMulticast(ctx context.Context, m api.PushMulticast) (api.FirebaseBatchSendResult, error) {
	var messages []api.PushMessage
	for _, token := range m.Tokens {
		if strings.HasPrefix(token, "ios:") != strings.HasPrefix(m.Tokens[0], "ios:") || strings.HasPrefix(token, "hms:") {
			return api.FirebaseBatchSendResult{}, errFirebase
		}
		messages = append(messages, api.PushMessage{Token: token, Data: m.Data, WebPush: m.WebPush})
	}
	return f.SendAll(ctx, messages)
}
