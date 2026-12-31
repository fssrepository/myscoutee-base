package service

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

func huaweiFixture(t *testing.T, handler testhttp.Transport) *HuaweiPushDelivery {
	t.Helper()
	previous := huaweiHTTP
	huaweiHTTP = &http.Client{Transport: handler}
	t.Cleanup(func() { huaweiHTTP = previous })
	t.Setenv("HUAWEI_PUSH_CLIENT_ID", "12345")
	t.Setenv("HUAWEI_PUSH_CLIENT_SECRET", "test &+client")
	if newHuawei(true) != nil {
		t.Fatal("demo enabled external delivery")
	}
	return newHuawei(false)
}

func TestHuaweiDeviceNotificationsAndBearerRenewal(t *testing.T) {
	var grants, sends int
	h := huaweiFixture(t, func(r *http.Request) (*http.Response, error) {
		if r.Method != "POST" {
			t.Fatal(r.Method)
		}
		if r.URL.String() == huaweiTokenURL {
			grants++
			if r.FormValue("client_secret") != "test &+client" || r.FormValue("client_id") != "12345" || r.FormValue("grant_type") != "client_credentials" || r.Header.Get("Authorization") != "" {
				t.Fatal("unexpected OAuth request")
			}
			return testhttp.JSON(200, fmt.Sprintf(`{"access_token":"grant%d","expires_in":"3600"}`, grants)), nil
		}
		if r.URL.String() != huaweiPushURL+"12345/messages:send" || r.Header.Get("Authorization") != fmt.Sprintf("Bearer grant%d", grants) {
			t.Fatal("missing or stale delivery grant")
		}
		var body struct {
			ValidateOnly *bool `json:"validate_only"`
			Message      struct {
				Token   []string
				Android struct {
					Notification struct {
						Title, Body string
						Foreground  *bool              `json:"foreground_show"`
						Click       struct{ Type int } `json:"click_action"`
					}
				}
			}
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		n := body.Message.Android.Notification
		if body.ValidateOnly == nil || *body.ValidateOnly || !slices.Equal(body.Message.Token, []string{"good", "bad"}) || n.Title != "Title" || n.Body != "Body" || n.Click.Type != 3 || n.Foreground == nil || *n.Foreground {
			t.Fatal("wrong recipients or notification")
		}
		sends++
		switch sends {
		case 1:
			return testhttp.JSON(200, `{"code":"80000000"}`), nil
		case 2:
			return testhttp.JSON(200, `{"code":"80100000","msg":"{\"success\":1,\"failure\":1,\"illegal_tokens\":[\"bad\"]}"}`), nil
		case 3:
			return testhttp.JSON(401, `{"msg":"private registration"}`), nil
		case 4:
			return testhttp.JSON(200, `{"code":"80200001","msg":"private registration"}`), nil
		case 5:
			return testhttp.JSON(200, `{"code":"80300007"}`), nil
		default:
			t.Fatal("unexpected delivery")
			return nil, nil
		}
	})
	for i, want := range []map[string]bool{{}, {"bad": true}, nil, nil, {"good": true, "bad": true}} {
		invalid, err := h.Send(t.Context(), []string{"good", "bad"}, "Title", "Body")
		if (err != nil) != (want == nil) || !maps.Equal(invalid, want) || (err != nil && strings.Contains(err.Error(), "private")) {
			t.Fatalf("send %d: invalid=%v err=%v", i, invalid, err)
		}
	}
	if grants != 3 || sends != 5 {
		t.Fatalf("grants=%d sends=%d", grants, sends)
	}
}

func TestHuaweiRejectsInconsistentReportsAndInvalidGrants(t *testing.T) {
	for _, partial := range []string{`{`, `{}`, `{"failure":1}`, `{"success":2,"failure":0}`, `{"success":1,"failure":1,"illegal_tokens":["other"]}`, `{"success":2,"failure":1,"illegal_tokens":["bad"]}`, `{"success":0,"failure":2,"illegal_tokens":["bad","bad"]}`} {
		if invalid, err := huaweiPartial([]string{"good", "bad"}, partial); err == nil || invalid != nil {
			t.Fatal("invalidated recipients without confirmation")
		}
	}
	var body string
	h := huaweiFixture(t, func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != huaweiTokenURL {
			t.Fatal("delivered without grant")
		}
		return testhttp.JSON(200, body), nil
	})
	for _, body = range []string{`{"access_token":"private","expires_in":2147483648}`, `{"access_token":"private"}`, `{"access_token":"private","expires_in":0}`, `{"access_token":"private\n","expires_in":3600}`, `{"expires_in":300}`, `not JSON`} {
		if _, err := h.Send(t.Context(), []string{"good"}, "Title", "Body"); err == nil || strings.Contains(err.Error(), "private") {
			t.Fatal("accepted or leaked an invalid grant")
		}
	}
	t.Setenv("HUAWEI_PUSH_CLIENT_ID", "-")
	if newHuawei(false) != nil {
		t.Fatal("accepted invalid client id")
	}
	if _, err := h.Send(t.Context(), make([]string, 501), "", ""); err == nil {
		t.Fatal("oversized batch")
	}
}

func TestHuaweiTransportFailuresNeverInvalidateDevices(t *testing.T) {
	var reply string
	calls := 0
	h := huaweiFixture(t, func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.String() == huaweiTokenURL {
			return testhttp.JSON(200, `{"access_token":"grant","expires_in":3600}`), nil
		}
		if reply == "" {
			return nil, errHuawei
		}
		return testhttp.JSON(200, reply), nil
	})
	if _, err := postHuawei(t.Context(), "%zz", "", "", nil, nil); err != errHuawei {
		t.Fatal(err)
	}
	if _, err := h.Send(t.Context(), nil, "", ""); err != errHuawei || calls != 0 {
		t.Fatal("empty delivery")
	}
	for _, reply = range []string{"", strings.Repeat("x", 1048577), `{"code":"x","msg":"secret"}`, `{"code":"1234567x","msg":"secret"}`, `{"code":"12345678","msg":"secret"}`} {
		bad, err := h.Send(t.Context(), []string{"device"}, "title", "body")
		if err == nil || bad != nil || strings.Contains(err.Error(), "secret") {
			t.Fatal(bad, err)
		}
	}
	if calls != 6 {
		t.Fatal("unexpected bearer refresh", calls)
	}
}

func TestHuaweiLateRejectionDoesNotClearRenewedBearer(t *testing.T) {
	if _, err := (*HuaweiPushDelivery)(nil).Send(t.Context(), []string{"phone"}, "", ""); err != errHuawei {
		t.Fatal(err)
	}
	if huaweiHTTP.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("redirect followed")
	}
	var h *HuaweiPushDelivery
	h = huaweiFixture(t, func(r *http.Request) (*http.Response, error) {
		if r.URL.String() == huaweiTokenURL {
			return testhttp.JSON(200, `{"access_token":"new","expires_in":120}`), nil
		}
		if r.Header.Get("Authorization") != "Bearer new" {
			t.Fatal("expired bearer reused")
		}
		h.mu.Lock()
		h.bearer = "renewed"
		h.mu.Unlock()
		return testhttp.JSON(401, "{}"), nil
	})
	h.bearer = "expired"
	if _, err := h.Send(t.Context(), []string{"phone"}, "title", "body"); err == nil || h.bearer != "renewed" {
		t.Fatal("lost newer bearer")
	}
	if _, err := h.sendNotification(t.Context(), "renewed", []string{"phone"}, map[string]any{"bad": make(chan bool)}); err != errHuawei {
		t.Fatal(err)
	}
	broken := testhttp.JSON(200, "{}")
	broken.Body = io.NopCloser(iotest.ErrReader(io.ErrUnexpectedEOF))
	huaweiHTTP.Transport = testhttp.Transport(func(*http.Request) (*http.Response, error) { return broken, nil })
	if status, err := postHuawei(t.Context(), huaweiTokenURL, "", "", nil, &map[string]any{}); status != 200 || err != errHuawei {
		t.Fatal(status, err)
	}
}
