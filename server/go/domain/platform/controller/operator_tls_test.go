package controller

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

func TestOperatorTLS(t *testing.T) {
	root := t.TempDir()
	inbox := filepath.Join(root, "inbox", "requests")
	if err := os.MkdirAll(inbox, 0700); err != nil {
		t.Fatal(err)
	}
	tls := service.TLSService{StateDir: root, Enabled: true, Demo: true}
	apply := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest("PUT", "/operator/configuration/tls", strings.NewReader(`{"enabled":true,"domain":"test.example","mode":"MANUAL","certificate":"fake-chain","privateKey":"fake-key"}`))
		w := httptest.NewRecorder()
		serveTLS(w, req, tls, "operator-id")
		return w
	}
	if w := apply(); w.Code != 503 {
		t.Fatalf("demo returned %d", w.Code)
	}
	if entries, err := os.ReadDir(inbox); err != nil || len(entries) != 0 {
		t.Fatal("demo changed inbox")
	}
	tls.Demo = false
	w := apply()
	var job dto.TLSJobDTO
	if w.Code != 202 || json.Unmarshal(w.Body.Bytes(), &job) != nil || job.Phase != "QUEUED" || strings.Contains(w.Body.String(), "fake-") {
		t.Fatal("unexpected TLS job response")
	}
	data, err := os.ReadFile(filepath.Join(inbox, job.JobID+".json"))
	if err != nil || !strings.Contains(string(data), `"requestedBy":"operator-id"`) || !strings.Contains(string(data), `"privateKey":"fake-key"`) {
		t.Fatal("worker request incomplete")
	}
	if state, err := tls.Status(job.JobID); err != nil || state.Phase != "QUEUED" {
		t.Fatal("queued job missing")
	}
}
