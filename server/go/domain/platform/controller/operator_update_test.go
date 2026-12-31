package controller

import (
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

func TestOperatorUpdateStatusAndEventPaging(t *testing.T) {
	const id = "upd_fedcba9876543210fedcba9876543210"
	const missing = "upd_00000000000000000000000000000000"
	u := operatorUpdates{config: service.UpdateConfig{StateDir: t.TempDir(), Enabled: true, SoftwareVersion: "1.6.1"}}
	dir := filepath.Join(u.config.StateDir, "jobs", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	row := `{"schemaVersion":1,"jobId":"` + id + `","phase":"COMPLETED","requestedAt":"2026-07-28T19:31:00Z","updatedAt":"2026-07-28T19:32:00Z"}`
	for name, body := range map[string]string{"status.json": row, "events.ndjson": row + "\n"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		id, suffix string
		demo       bool
		code       int
		want       string
	}{
		{"", "", true, 200, `"enabled":false`},
		{"", "", false, 200, id},
		{id, "", false, 200, "COMPLETED"},
		{id, "", true, 409, ""},
		{missing, "", false, 404, ""},
		{"invalid", "", false, 400, ""},
		{id, "/events", true, 409, ""},
		{id, "/events?limit=1&after=0", false, 200, `"nextAfter":1`},
		{id, "/events?after=1", false, 200, `"items":[]`},
		{id, "/events?after=-1", false, 400, ""},
		{id, "/events?after=x", false, 400, ""},
		{id, "/events?limit=x", false, 400, ""},
		{id, "/events?limit=101", false, 400, ""},
	} {
		r := httptest.NewRequest("GET", "/operator/updates/jobs/"+tc.id+tc.suffix, nil)
		r.SetPathValue("jobId", tc.id)
		w := httptest.NewRecorder()
		u.readJob(w, r, account.Accounts{Sessions: account.Sessions{Demo: tc.demo}}, nil)
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.want) || tc.demo && strings.Contains(w.Body.String(), id) {
			t.Errorf("job %q %s demo=%v got %d %s", tc.id, tc.suffix, tc.demo, w.Code, w.Body.String())
		}
	}
}

func TestOperatorApprovalsRejectUnavailableOrInvalidUpdates(t *testing.T) {
	c := service.UpdateConfig{Enabled: true, StateDir: filepath.Join(t.TempDir(), "missing")}
	p := &account.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "operator"}}
	for _, tc := range []struct {
		previous, body string
		demo, enabled  bool
		code           int
	}{
		{"", "null", false, true, 400},
		{"", "{}", true, true, 409},
		{"", "{}", false, false, 409},
		{"", "{}", false, true, 400},
		{"bad", "", false, true, 400},
		{"upd_fedcba9876543210fedcba9876543210", "", false, true, 404},
	} {
		c.Enabled = tc.enabled
		u := operatorUpdates{config: c, approveJob: (&service.UpdateJobs{Config: c}).Approve, workerCtx: t.Context()}
		r := httptest.NewRequest("POST", "/operator/updates", strings.NewReader(tc.body))
		r.SetPathValue("jobId", tc.previous)
		w := httptest.NewRecorder()
		u.approve(w, r, account.Accounts{Sessions: account.Sessions{Demo: tc.demo}}, p)
		if w.Code != tc.code {
			t.Errorf("%+v got %d", tc, w.Code)
		}
	}
	if _, err := os.Stat(c.StateDir); !os.IsNotExist(err) {
		t.Fatal("invalid approvals created state")
	}
	for version, want := range map[string]int{"invalid": 400, "1.6.1": 503} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/operator/updates/releases/"+version, nil)
		r.SetPathValue("version", version)
		operatorUpdates{loadReleases: c.Releases}.releases(w, r, account.Accounts{}, p)
		if w.Code != want {
			t.Errorf("version %s got %d want %d", version, w.Code, want)
		}
	}
	for err, want := range map[error]int{service.ErrReleaseKey: 428, service.ErrReleaseMetadata: 412, service.ErrReleaseChanged: 409, errors.New("upstream"): 502} {
		if code := releaseError(err); code != want {
			t.Errorf("%v got %d want %d", err, code, want)
		}
	}
}
