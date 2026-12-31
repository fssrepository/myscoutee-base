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
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
	"unicode"
)

const huaweiTokenURL = "https://oauth-login.cloud.huawei.com/oauth2/v3/token"
const huaweiPushURL = "https://push-api.cloud.huawei.com/v1/"

var huaweiHTTP = &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: 4 * time.Second}).DialContext, IdleConnTimeout: 90 * time.Second}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
var errHuawei = errors.New("Huawei Push Kit request failed")

type HuaweiPushDelivery struct {
	id, secret string
	mu         sync.Mutex
	bearer     string
	renew      time.Time
}

func huaweiConfigured(demo bool) bool {
	return !demo && huaweiClient.MatchString(strings.TrimSpace(os.Getenv("HUAWEI_PUSH_CLIENT_ID"))) && strings.TrimSpace(os.Getenv("HUAWEI_PUSH_CLIENT_SECRET")) != ""
}

func newHuawei(demo bool) *HuaweiPushDelivery {
	if !huaweiConfigured(demo) {
		return nil
	}
	return &HuaweiPushDelivery{id: strings.TrimSpace(os.Getenv("HUAWEI_PUSH_CLIENT_ID")), secret: strings.TrimSpace(os.Getenv("HUAWEI_PUSH_CLIENT_SECRET"))}
}

func postHuawei(ctx context.Context, endpoint, contentType, auth string, data []byte, out any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(data))
	if err != nil {
		return 0, errHuawei
	}
	req.Header.Set("Content-Type", contentType)
	if auth != "" {
		req.Header.Set("Authorization", "Bearer "+auth)
	}
	res, err := huaweiHTTP.Do(req)
	if err != nil {
		return 0, errHuawei
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return res.StatusCode, errHuawei
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 1048577))
	if err != nil || len(body) > 1048576 || json.Unmarshal(body, out) != nil {
		return 200, errHuawei
	}
	return 200, nil
}

func (h *HuaweiPushDelivery) access(ctx context.Context) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	if h.bearer != "" && now.Before(h.renew) {
		return h.bearer, nil
	}
	form := url.Values{"grant_type": {"client_credentials"}, "client_id": {h.id}, "client_secret": {h.secret}}.Encode()
	var response struct {
		Access  string      `json:"access_token"`
		Expires json.Number `json:"expires_in"`
	}
	_, err := postHuawei(ctx, huaweiTokenURL, "application/x-www-form-urlencoded", "", []byte(form), &response)
	lifetime, parse := response.Expires.Int64()
	if err != nil || parse != nil || lifetime < 1 || lifetime > 2147483647 || strings.TrimSpace(response.Access) == "" || strings.IndexFunc(response.Access, unicode.IsControl) >= 0 {
		return "", errors.New("invalid Huawei OAuth response")
	}
	h.bearer = response.Access
	h.renew = now.Add(time.Duration(max(0, lifetime-60)) * time.Second)
	return h.bearer, nil
}

// Never propagate provider response bodies. They may contain registration tokens.
func huaweiPartial(tokens []string, message string) (map[string]bool, error) {
	var partial struct {
		Illegal []string `json:"illegal_tokens"`
		Failure *int     `json:"failure"`
		Success *int     `json:"success"`
	}
	invalid := map[string]bool{}
	submitted := map[string]bool{}
	for _, token := range tokens {
		submitted[token] = true
	}
	if json.Unmarshal([]byte(message), &partial) != nil || partial.Failure == nil || partial.Success == nil {
		return nil, errHuawei
	}
	for _, token := range partial.Illegal {
		if !submitted[token] {
			return nil, errHuawei
		}
		invalid[token] = true
	}
	if len(invalid) == 0 || *partial.Failure != len(invalid) || *partial.Success != len(tokens)-len(invalid) {
		return nil, errHuawei
	}
	return invalid, nil
}

func (h *HuaweiPushDelivery) Send(ctx context.Context, tokens []string, title, body string) (map[string]bool, error) {
	if h == nil || len(tokens) == 0 || len(tokens) > 500 {
		return nil, errHuawei
	}
	access, err := h.access(ctx)
	if err != nil {
		return nil, err
	}
	notification := map[string]any{"title": title, "body": body, "click_action": map[string]int{"type": 3}, "foreground_show": false}
	return h.sendNotification(ctx, access, tokens, notification)
}

func (h *HuaweiPushDelivery) sendNotification(ctx context.Context, access string, tokens []string, notification map[string]any) (map[string]bool, error) {
	data, err := json.Marshal(map[string]any{"validate_only": false, "message": map[string]any{"token": tokens, "android": map[string]any{"notification": notification}}})
	if err != nil {
		return nil, errHuawei
	}
	var result struct {
		Code    string `json:"code"`
		Message string `json:"msg"`
	}
	status, err := postHuawei(ctx, huaweiPushURL+h.id+"/messages:send", "application/json; charset=UTF-8", access, data, &result)
	if status == 401 || result.Code == "80200001" {
		h.mu.Lock()
		if h.bearer == access {
			h.bearer = ""
		}
		h.mu.Unlock()
	}
	if err != nil {
		return nil, err
	}
	switch result.Code {
	case "80000000":
		return map[string]bool{}, nil
	case "80300007":
		invalid := map[string]bool{}
		for _, token := range tokens {
			invalid[token] = true
		}
		return invalid, nil
	case "80100000":
		return huaweiPartial(tokens, result.Message)
	default:
		if len(result.Code) != 8 || !huaweiClient.MatchString(result.Code) {
			return nil, errHuawei
		}
		return nil, fmt.Errorf("Huawei Push Kit rejected delivery, code %s", result.Code)
	}
}
