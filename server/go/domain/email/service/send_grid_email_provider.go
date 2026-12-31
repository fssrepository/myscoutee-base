package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
)

var sendGridHTTP = &http.Client{
	Timeout:       20 * time.Second,
	Transport:     &http.Transport{DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext, TLSHandshakeTimeout: 10 * time.Second, IdleConnTimeout: 90 * time.Second},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func retryAfter(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if value, err := strconv.ParseInt(raw, 10, 64); err == nil {
		return max(0, value)
	}
	if date, err := http.ParseTime(raw); err == nil {
		return max(0, int64(time.Until(date)/time.Second))
	}
	return 0
}

func sendGridPayload(q api.EmailSendRequest) map[string]any {
	t := strings.TrimSpace
	if q.Metadata == nil {
		q.Metadata = map[string]string{}
	}
	content := make([]map[string]string, 0, 2)
	if t(q.TextBody) != "" {
		content = append(content, map[string]string{"type": "text/plain", "value": q.TextBody})
	}
	if t(q.HTMLBody) != "" {
		content = append(content, map[string]string{"type": "text/html", "value": q.HTMLBody})
	}
	return map[string]any{
		"from":             map[string]string{"email": t(q.FromEmail), "name": t(q.FromName)},
		"reply_to":         map[string]string{"email": t(q.ReplyTo)},
		"subject":          t(q.Subject),
		"personalizations": []map[string]any{{"to": []map[string]string{{"email": t(q.ToEmail), "name": t(q.ToName)}}, "custom_args": q.Metadata}},
		"content":          content,
	}
}

func sendGrid(ctx context.Context, q api.EmailSendRequest, credential string) api.EmailSendResult {
	if strings.TrimSpace(q.ToEmail) == "" {
		return rejected("Missing recipient email.")
	}
	if strings.TrimSpace(credential) == "" {
		return rejected("Missing SendGrid API key.")
	}
	endpoint, ok := os.LookupEnv("EMAIL_SENDGRID_ENDPOINT")
	if !ok {
		endpoint = "https://api.sendgrid.com/v3/mail/send"
	}
	if strings.TrimSpace(endpoint) == "" {
		return rejected("Missing SendGrid endpoint.")
	}
	return postSendGrid(ctx, endpoint, credential, sendGridPayload(q))
}

func postSendGrid(ctx context.Context, endpoint, credential string, body map[string]any) api.EmailSendResult {
	payload, err := json.Marshal(body)
	if err != nil {
		return rejected("Invalid email payload.")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSpace(endpoint), bytes.NewReader(payload))
	if err != nil || req.URL.Host == "" || (req.URL.Scheme != "https" && req.URL.Scheme != "http") {
		return rejected("Invalid SendGrid endpoint.")
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(credential))
	req.Header.Set("Content-Type", "application/json")
	response, err := sendGridHTTP.Do(req)
	if err != nil {
		var op *net.OpError
		if errors.As(err, &op) && op.Op == "dial" {
			return api.Retryable("Unable to connect to the email provider.", 0)
		}
		return api.Unknown("Email provider response was not received; delivery outcome is unknown.")
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 65536))
	if err != nil {
		return api.Unknown("Email provider response was not received; delivery outcome is unknown.")
	}
	status := response.StatusCode
	if status >= 200 && status < 300 {
		return api.EmailSendResult{Accepted: true, ProviderMessageID: strings.TrimSpace(response.Header.Get("X-Message-Id"))}
	}
	if status == 429 || status >= 500 {
		return api.Retryable(fmt.Sprintf("SendGrid temporarily unavailable (%d).", status), retryAfter(response.Header.Get("Retry-After")))
	}
	preview := []rune(strings.TrimSpace(string(data)))
	if len(preview) > 400 {
		preview = append(preview[:397], '.', '.', '.')
	}
	return rejected(fmt.Sprintf("SendGrid status %d: %s", status, string(preview)))
}
