package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	secrets "github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func emailConfig(t *testing.T, s Subscriptions) bson.M {
	t.Helper()
	cred, err := s.Secrets.EncryptEmailSecret(t.Context(), secrets.Provider, "operator-key")
	if err != nil {
		t.Fatal(err)
	}
	return bson.M{"revision": int64(2), "enabled": true, "providerId": "sendgrid", "fromEmail": "sender@example.test", "fromName": "Sender", "credential": cred}
}

// Mirror OperatorEmailConfigurationServiceTest, including the stale edit guard
// before encryption and the absence of the stored credential in snapshots.
func TestOperatorEmailSave(t *testing.T) {
	ctx := t.Context()
	s := testSubscriptions(t)
	current := emailConfig(t, s)
	for _, tc := range []struct {
		name   string
		before bson.D
		q      Save
		keep   bool
	}{
		{"first", mt.Rows(emailSettings), Save{ProviderID: " sendgrid ", FromEmail: " sender@example.test ", FromName: " Sender ", Credential: " operator-key ", Enabled: true}, true},
		{"retain", mt.Rows(emailSettings, current), Save{ExpectedRevision: 2, ProviderID: "sendgrid", FromEmail: "sender@example.test", FromName: "Sender", Enabled: true}, true},
		{"clear", mt.Rows(emailSettings, current), Save{ExpectedRevision: 2, ProviderID: "sendgrid", ClearCredential: true}, false},
		{"remove provider", mt.Rows(emailSettings, current), Save{ExpectedRevision: 2}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			next := bson.M{"revision": tc.q.ExpectedRevision + 1, "enabled": tc.q.Enabled, "providerId": strings.TrimSpace(tc.q.ProviderID)}
			if tc.keep {
				next["credential"] = current["credential"]
			}
			f := mt.New(t, tc.before, mt.Written(1), mt.Rows(emailSettings, next), mt.Rows(emailSettings, next))
			d := Delivery{DB: f.DB, Subscriptions: s}
			snapshot, err := d.Save(ctx, tc.q)
			if err != nil || snapshot["revision"] != next["revision"] || snapshot["credentialConfigured"] != tc.keep || snapshot["availableProviders"].([]bson.M)[0]["id"] != "sendgrid" {
				t.Fatalf("snapshot: %v, %v", snapshot, err)
			}
			if _, ok := snapshot["credential"]; ok {
				t.Fatal("snapshot returned a secret")
			}
			enabled, err := d.Enabled(ctx)
			if err != nil || enabled != tc.keep {
				t.Fatalf("enabled=%v err=%v", enabled, err)
			}
			cmd := f.Commands[1]
			op := cmd.Lookup("updates", "0").Document()
			if cmd.Lookup("update").StringValue() != emailSettings || op.Lookup("q", "_id").StringValue() != "global" || op.Lookup("q", "revision").AsInt64() != tc.q.ExpectedRevision || op.Lookup("u", "$inc", "revision").AsInt64() != 1 || op.Lookup("upsert").Boolean() != (tc.q.ExpectedRevision == 0) {
				t.Fatal("invalid revision guard", op)
			}
			fields := op.Lookup("u", "$set").Document()
			if strings.Contains(fields.String(), "operator-key") || fields.Lookup("providerId").StringValue() != next["providerId"] {
				t.Fatal("settings not normalized or plaintext persisted")
			}
			if !tc.keep {
				if fields.Lookup("credential").Type != bson.TypeNull {
					t.Fatal("old credential retained")
				}
				return
			}
			var env dto.EncryptedSecret
			if err := bson.Unmarshal(fields.Lookup("credential").Document(), &env); err != nil {
				t.Fatal(err)
			}
			key, err := s.Secrets.DecryptEmailSecret(ctx, secrets.Provider, &env)
			if err != nil || key == nil || *key != "operator-key" || fields.Lookup("fromName").StringValue() != "Sender" || fields.Lookup("fromEmail").StringValue() != "sender@example.test" {
				t.Fatal("incorrect sender or credential", err)
			}
		})
	}
}

func TestOperatorEmailRejectsInvalidOrStaleWrites(t *testing.T) {
	ctx := t.Context()
	// No encryptor: issuing a provider secret on any of these paths would fail.
	for _, q := range []Save{
		{ProviderID: "noop"}, {FromName: strings.Repeat("x", 101)}, {FromEmail: strings.Repeat("a", 255) + "@example.test"}, {FromEmail: "bad address"}, {Credential: strings.Repeat("x", 4097)}, {Credential: "two\nlines"},
		{Enabled: true}, {Enabled: true, ProviderID: "sendgrid"}, {Enabled: true, ProviderID: "sendgrid", FromEmail: "sender@example.test"}, {ExpectedRevision: 2, Credential: "operator-key"},
	} {
		f := mt.New(t, mt.Rows(emailSettings))
		_, err := (Delivery{DB: f.DB}).Save(ctx, q)
		want := ErrInvalid
		if q.ExpectedRevision != 0 {
			want = ErrChanged
		}
		if !errors.Is(err, want) || len(f.Commands) != 1 {
			t.Errorf("want %v, got %v and %d operations", want, err, len(f.Commands))
		}
	}
	s := testSubscriptions(t)
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", "/nonexistent/test-key")
	for _, tc := range []struct {
		name    string
		replies []bson.D
		changed bool
		q       Save
	}{
		{"read", []bson.D{mt.Failure()}, false, Save{}},
		{"encrypt", []bson.D{mt.Rows(emailSettings)}, false, Save{Credential: "new"}},
		{"lost race", []bson.D{mt.Rows(emailSettings), duplicateKey()}, true, Save{}},
		{"changed revision", []bson.D{mt.Rows(emailSettings), mt.Written(0)}, true, Save{}},
		{"write", []bson.D{mt.Rows(emailSettings), mt.Failure()}, false, Save{}},
		{"refresh", []bson.D{mt.Rows(emailSettings), mt.Written(1), mt.Failure()}, false, Save{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			if _, err := (Delivery{DB: f.DB, Subscriptions: s}).Save(ctx, tc.q); err == nil || errors.Is(err, ErrChanged) != tc.changed || len(f.Commands) != len(tc.replies) {
				t.Fatal(err, len(f.Commands))
			}
		})
	}
}

func emailLabels(t *testing.T) *i18n.Cache {
	t.Helper()
	cache := i18n.Consumer(func(_ context.Context, _, lang, _ string) (i18n.Bundle, error) {
		return i18n.Bundle{Lang: lang, Version: "v1", Data: map[string]string{"email.sender": "Feladó", "email.unsubscribe.action": "Leiratkozás"}}, nil
	})
	selected, err := cache.Resolve(t.Context(), "hu")
	if err != nil {
		t.Fatal(err)
	}
	return selected
}

func interceptEmail(t *testing.T, transport testhttp.Transport) {
	t.Helper()
	old := sendGridHTTP
	t.Cleanup(func() { sendGridHTTP = old })
	sendGridHTTP = &http.Client{Transport: transport}
}

func TestEmailProviderHonorsSuppressionAndDecoratesBothPaths(t *testing.T) {
	s := testSubscriptions(t)
	cfg := emailConfig(t, s)
	t.Setenv("EMAIL_PROVIDER", " SendGrid ")
	t.Setenv("EMAIL_SENDGRID_API_KEY", "default-key")
	t.Setenv("EMAIL_SENDGRID_ENDPOINT", "https://mail.example.test")
	for _, configured := range []bool{false, true} {
		for _, suppressed := range []bool{false, true} {
			var replies []bson.D
			expectedKey := "default-key"
			if configured {
				replies = append(replies, mt.Rows(emailSettings, cfg))
				expectedKey = "operator-key"
			}
			if suppressed {
				replies = append(replies, mt.Rows(unsubscribed, bson.M{"_id": "hashed"}))
			} else {
				replies = append(replies, mt.Rows(unsubscribed), mt.Rows("deploymentConfigurations", bson.M{"branding": bson.M{"productName": "Demo", "logoUrl": "/logo.png"}}))
			}
			f := mt.New(t, replies...)
			d := Delivery{DB: f.DB, Subscriptions: s, Labels: emailLabels(t), Demo: true}
			calls := 0
			interceptEmail(t, func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Header.Get("Authorization") != "Bearer "+expectedKey || r.Method != "POST" {
					t.Fatal("incorrect delivery credential or method")
				}
				var payload struct {
					From    map[string]string
					ReplyTo map[string]string `json:"reply_to"`
					Content []struct{ Type, Value string }
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					t.Fatal(err)
				}
				if len(payload.Content) != 2 {
					t.Fatal("missing alternative")
				}
				text, html := payload.Content[0].Value, payload.Content[1].Value
				_, part, ok := strings.Cut(text, "Leiratkozás: https://example.test/api/public/email/unsubscribe#token=")
				token, _, _ := strings.Cut(part, "\n")
				ticket, err := s.decode(t.Context(), token)
				if !ok || err != nil || ticket.Mode != "DEMO" || !strings.Contains(html, token) || !strings.Contains(html, "&lt;subject&gt;") || strings.Contains(html, "<head>") {
					t.Fatal("invalid presentation or unsubscribe link", err)
				}
				if configured {
					if payload.From["name"] != "Sender" || payload.From["email"] != "sender@example.test" || payload.ReplyTo["email"] != "sender@example.test" || !strings.Contains(html, "<em>body</em>") {
						t.Fatal("operator sender or HTML not applied")
					}
				} else if payload.From["name"] != "Demo" || !strings.Contains(html, "&lt;body&gt;") {
					t.Fatal("missing fallback branding or text escaping")
				}
				return testhttp.JSON(202, ""), nil
			})
			send := d.SendDefault
			q := api.EmailSendRequest{ToEmail: " QA@example.test ", FromEmail: "default@example.test", Subject: "<subject>", TextBody: "<body>", Metadata: map[string]string{"locale": "hu"}}
			if configured {
				send = d.Send
				q.HTMLBody = "<html><head>discard</head><body><em>body</em></body></html>"
			}
			got, err := send(t.Context(), q)
			if err != nil || got.Suppressed != suppressed || got.Accepted == suppressed || calls != map[bool]int{true: 0, false: 1}[suppressed] || len(f.Commands) != len(replies) {
				t.Fatalf("configured %t, suppressed %t, got %+v err=%v calls=%d", configured, suppressed, got, err, calls)
			}
		}
	}
}

func TestDeliveryFailuresAndDisabledProviders(t *testing.T) {
	s := testSubscriptions(t)
	ctx := t.Context()
	q := api.EmailSendRequest{ToEmail: "qa@example.test"}
	for _, tc := range []struct {
		reply   bson.D
		missing bool
		message string
	}{
		{mt.Failure(), false, ""},
		{mt.Rows(emailSettings), false, "not configured"},
		{mt.Rows(emailSettings, bson.M{"enabled": true}), false, "not configured"},
		{mt.Rows(emailSettings, bson.M{"enabled": true, "credential": bson.M{}, "providerId": "other"}), false, "unavailable"},
		{mt.Rows(emailSettings, bson.M{"enabled": true, "credential": bson.M{}, "providerId": "sendgrid"}), false, ""},
		{mt.Rows(emailSettings, emailConfig(t, s)), true, "Missing SendGrid"},
	} {
		f := mt.New(t, tc.reply)
		d := Delivery{DB: f.DB, Subscriptions: s}
		if tc.missing {
			d.Subscriptions.Secrets = missingEmailSecret{}
		}
		got, err := d.Send(ctx, q)
		if got.Accepted || (err == nil) != (tc.message != "") || !strings.Contains(got.ErrorMessage, tc.message) {
			t.Fatal(got, err)
		}
	}
	t.Setenv("EMAIL_PROVIDER", "unsupported")
	if CurrentProviderKey() != "noop" {
		t.Fatal("unknown provider enabled")
	}
	labels := emailLabels(t)
	for _, tc := range []struct {
		name    string
		replies []bson.D
	}{
		{"recipient", nil}, {"lookup", []bson.D{mt.Failure()}}, {"branding", []bson.D{mt.Rows(unsubscribed), mt.Failure()}},
		{"logo", []bson.D{mt.Rows(unsubscribed), mt.Rows("deploymentConfigurations", bson.M{"branding": bson.M{"logoUrl": "ftp://bad.test"}})}},
		{"link", []bson.D{mt.Rows(unsubscribed)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := q
			if tc.name == "recipient" {
				req.ToEmail = " "
			}
			if tc.name == "link" {
				t.Setenv("EMAIL_BASE_URL", "relative")
			}
			d := Delivery{DB: mt.New(t, tc.replies...).DB, Subscriptions: s, Labels: labels}
			if got, err := d.SendDefault(ctx, req); err == nil || got.Accepted {
				t.Fatal("unexpected success", got)
			}
		})
	}
	d := Delivery{DB: mt.New(t, mt.Rows(unsubscribed), mt.Rows("deploymentConfigurations"), mt.Rows(unsubscribed), mt.Rows("deploymentConfigurations")).DB, Subscriptions: s, Labels: labels}
	q.HTMLBody = "<b>fragment</b>"
	if got, err := d.SendDefault(ctx, q); err != nil || !got.Accepted || !strings.HasPrefix(got.ProviderMessageID, "noop-") {
		t.Fatal(got, err)
	}
	if got, err := d.deliver(ctx, "unknown", q, ""); err != nil || got.Accepted || !strings.Contains(got.ErrorMessage, "unavailable") {
		t.Fatal(got, err)
	}
}

type readFailure struct{}

func (readFailure) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestSendGridTransportErrors(t *testing.T) {
	q := api.EmailSendRequest{ToEmail: "qa@example.test", HTMLBody: "<p>Hello</p>"}
	send := func() api.EmailSendResult { return sendGrid(t.Context(), q, "test") }
	if sendGrid(t.Context(), api.EmailSendRequest{}, "test").ErrorMessage != "Missing recipient email." || sendGrid(t.Context(), q, " ").ErrorMessage != "Missing SendGrid API key." {
		t.Fatal("missing delivery details")
	}
	for _, endpoint := range []string{"", "%", "/no-host", "ftp://invalid.test"} {
		t.Setenv("EMAIL_SENDGRID_ENDPOINT", endpoint)
		if got := send(); !strings.Contains(got.ErrorMessage, "endpoint") || got.Retryable {
			t.Fatalf("endpoint %s: %v", endpoint, got)
		}
	}
	t.Setenv("EMAIL_SENDGRID_ENDPOINT", "https://mail.example.test")
	for _, status := range []int{0, 200, 302, 400, 503} {
		interceptEmail(t, func(*http.Request) (*http.Response, error) {
			if status == 0 {
				return nil, &net.OpError{Op: "dial", Err: errors.New("offline")}
			}
			response := testhttp.JSON(status, "denied")
			switch status {
			case 200:
				response.Body = io.NopCloser(readFailure{})
			case 400:
				response.Body = io.NopCloser(strings.NewReader(strings.Repeat("Ő", 500)))
			case 503:
				response.Header.Set("Retry-After", time.Now().Add(time.Hour).UTC().Format(http.TimeFormat))
			}
			return response, nil
		})
		r := send()
		if r.Accepted || r.OutcomeUnknown != (status == 200) || r.Retryable != (status == 0 || status == 503) {
			t.Fatal(status, r)
		}
		if status == 503 && (r.RetryAfterSeconds < 3500 || r.RetryAfterSeconds > 3600) {
			t.Fatal("invalid retry date")
		}
		if status == 400 && !strings.HasSuffix(r.ErrorMessage, strings.Repeat("Ő", 397)+"...") {
			t.Fatal("truncation")
		}
		if status == 302 && !strings.HasSuffix(r.ErrorMessage, "denied") {
			t.Fatal("rejection omitted")
		}
	}
	if retryAfter("-1") != 0 || retryAfter("bad") != 0 {
		t.Fatal("invalid backoff")
	}
}

func TestTemplateRendererMatchesJavaSentenceBoundaries(t *testing.T) {
	vars := map[string]string{"name": "Sam", "action": "Open & Continue"}
	got, err := (Renderer{}).RenderText(t.Context(), "@name, support@myscoutee.local @unknown_token @name.", vars)
	if err != nil || got != "Sam, support@myscoutee.local @unknown_token Sam." || RenderSubject("{{name}}!", vars) != "Sam!" || RenderHTML("@action", vars) != "Open &amp; Continue" || RenderText("  ", vars) != "" {
		t.Fatal(got, err)
	}
}
