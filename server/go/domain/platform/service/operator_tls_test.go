package service

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

func TestManagedHTTPSState(t *testing.T) {
	const id = "tls_0123456789abcdef0123456789abcdef"
	for _, s := range []TLSService{{}, {Enabled: true, Demo: true}} {
		if cfg, err := s.Configuration(); err != nil || cfg.Capability != "BACKEND_UNAVAILABLE" || cfg.UnavailableReason == nil {
			t.Fatal(cfg, err)
		}
		if _, err := s.Status(id); !errors.Is(err, ErrTLSUnavailable) {
			t.Fatal(err)
		}
	}
	s := TLSService{Enabled: true, StateDir: "/"}
	if _, err := s.Configuration(); !errors.Is(err, ErrTLSUnavailable) {
		t.Fatal(err)
	}
	s.StateDir = t.TempDir()
	root := filepath.Join(s.StateDir, "runtime")
	job := filepath.Join(root, "jobs", id)
	if err := os.MkdirAll(job, 0700); err != nil {
		t.Fatal(err)
	}
	if cfg, err := s.Configuration(); err != nil || !cfg.AutoRenew || cfg.Mode != dto.TLSCertificateModeAutomatic {
		t.Fatal(cfg, err)
	}
	write := func(path, data string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	config := filepath.Join(root, "configuration.json")
	status := filepath.Join(job, "status.json")
	for _, bad := range []string{"{", strings.Repeat("x", 256*1024+1)} {
		write(config, bad)
		write(status, bad)
		if _, err := s.Configuration(); !errors.Is(err, ErrTLSUnavailable) {
			t.Fatal(err)
		}
		if _, err := s.Status(id); !errors.Is(err, ErrTLSUnavailable) {
			t.Fatal(err)
		}
	}
	write(status, `{"jobId":"other","phase":"COMPLETED"}`)
	if _, err := s.Status(id); !errors.Is(err, ErrTLSUnavailable) {
		t.Fatal(err)
	}
	write(status, `{"jobId":"`+id+`","phase":"COMPLETED","percent":100}`)
	if got, err := s.Status(" " + id); err != nil || got.Phase != dto.TLSJobPhaseCompleted || got.Percent != 100 {
		t.Fatal(got, err)
	}
	write(config, `{"domain":" App.Example ","contactEmail":" A@EXAMPLE.ORG ","mode":"MANUAL","certificateConfigured":true,"certificateIssuer":" Issuer ","certificateExpiresAt":" ","updatedAt":" now "}`)
	cfg, err := s.Configuration()
	if err != nil || cfg.Domain != "app.example" || cfg.ContactEmail != "a@example.org" || cfg.CertificateExpiresAt != nil || *cfg.CertificateIssuer != "Issuer" || *cfg.UpdatedAt != "now" {
		t.Fatal(cfg, err)
	}
	update := dto.TLSConfigurationUpdateDTO{Mode: dto.TLSCertificateModeManual, Enabled: true, Domain: "app.example"}
	if err := s.validate("APPLY", update, "operator"); err != nil {
		t.Fatal(err)
	}
	update.Domain = "other.example"
	if err := s.validate("APPLY", update, "operator"); !errors.Is(err, ErrInvalidTLS) {
		t.Fatal("reused a different domain", err)
	}
	if err := os.Remove(config); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(status, config); err != nil {
		t.Fatal(err)
	}
	if cfg, err := s.Configuration(); err != nil || !cfg.AutoRenew || cfg.CertificateConfigured {
		t.Fatal(cfg, err)
	}
}

func TestManagedHTTPSRejectsIncompleteRequests(t *testing.T) {
	s := TLSService{Enabled: true, StateDir: t.TempDir()}
	auto := dto.TLSConfigurationUpdateDTO{Enabled: true, Mode: dto.TLSCertificateModeAutomatic, Domain: "test.example", ContactEmail: "a@example.org"}
	for _, actor := range []string{"", "operator\nline", strings.Repeat("x", 161)} {
		if err := s.validate("APPLY", auto, actor); !errors.Is(err, ErrInvalidTLS) {
			t.Error(actor, err)
		}
	}
	if _, err := s.Enqueue("APPLY", auto, "operator"); !errors.Is(err, ErrTLSUnavailable) {
		t.Fatal(err)
	}
	if err := s.validate("unknown", auto, "operator"); !errors.Is(err, ErrInvalidTLS) {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*dto.TLSConfigurationUpdateDTO){
		"disabled test": func(v *dto.TLSConfigurationUpdateDTO) { v.Enabled = false },
		"domain":        func(v *dto.TLSConfigurationUpdateDTO) { v.Domain = "-wrong.example" },
		"long domain":   func(v *dto.TLSConfigurationUpdateDTO) { v.Domain = strings.Repeat("x", 254) },
		"missing email": func(v *dto.TLSConfigurationUpdateDTO) { v.ContactEmail = "invalid" },
		"long email":    func(v *dto.TLSConfigurationUpdateDTO) { v.ContactEmail = strings.Repeat("x", 255) },
		"certificate":   func(v *dto.TLSConfigurationUpdateDTO) { v.Certificate = strings.Repeat("x", 131073) },
		"key":           func(v *dto.TLSConfigurationUpdateDTO) { v.PrivateKey = strings.Repeat("x", 131073) },
		"mode":          func(v *dto.TLSConfigurationUpdateDTO) { v.Mode = "unknown" },
		"renew":         func(v *dto.TLSConfigurationUpdateDTO) { v.Mode = dto.TLSCertificateModeManual; v.AutoRenew = true },
		"missing key":   func(v *dto.TLSConfigurationUpdateDTO) { v.Mode = dto.TLSCertificateModeManual; v.Certificate = "chain" },
		"missing chain": func(v *dto.TLSConfigurationUpdateDTO) { v.Mode = dto.TLSCertificateModeManual; v.PrivateKey = "key" },
	} {
		v := auto
		change(&v)
		if err := s.validate("TEST_CERTIFICATE", v, "operator"); !errors.Is(err, ErrInvalidTLS) {
			t.Error(name, err)
		}
	}
}

func TestManualTLSRequestIsPrivateAndComplete(t *testing.T) {
	s := TLSService{Enabled: true, StateDir: t.TempDir()}
	dir := filepath.Join(s.StateDir, "inbox", "requests")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	v := dto.TLSConfigurationUpdateDTO{Enabled: true, Mode: dto.TLSCertificateModeManual, Domain: " app.example ", Certificate: " chain ", PrivateKey: " secret "}
	job, err := s.Enqueue("APPLY", v, " operator ")
	if err != nil || !jobID.MatchString(job.JobID) || job.Phase != dto.TLSJobPhaseQueued || job.UpdatedAt == "" || job.Configuration != nil {
		t.Fatal(job, err)
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 || files[0].Name() != job.JobID+".json" {
		t.Fatal(files, err)
	}
	info, err := files[0].Info()
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal(info, err)
	}
	data, err := os.ReadFile(filepath.Join(dir, files[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		SchemaVersion                           int
		JobID, Action, RequestedBy, RequestedAt string
		Configuration                           dto.TLSConfigurationUpdateDTO
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatal(err)
	}
	v.Domain, v.Certificate, v.PrivateKey = "app.example", "chain", "secret"
	if payload.SchemaVersion != 1 || payload.JobID != job.JobID || payload.RequestedAt != job.UpdatedAt || payload.RequestedBy != "operator" || payload.Action != "APPLY" || payload.Configuration != v {
		t.Fatal("incorrect worker request")
	}
}

func TestTLSStatusBeforeWorkerAndUnreadableConfiguration(t *testing.T) {
	s := TLSService{Enabled: true, StateDir: t.TempDir()}
	dir := filepath.Join(s.StateDir, "inbox", "requests")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	const id = "tls_0123456789abcdef0123456789abcdef"
	if _, err := s.Status("../" + id); err != ErrInvalidTLS {
		t.Fatal(err)
	}
	if _, err := s.Status(id); err != ErrJobMissing {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".json"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if job, err := s.Status(id); err != nil || job.JobID != id || job.Phase != dto.TLSJobPhaseQueued || job.Message == nil || *job.Message != "operator.configuration.tls.job.queued" {
		t.Fatal(job, err)
	}
	if err := os.WriteFile(filepath.Join(s.StateDir, "runtime"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.validate("APPLY", dto.TLSConfigurationUpdateDTO{Mode: dto.TLSCertificateModeManual}, "operator"); err != ErrTLSUnavailable {
		t.Fatal(err)
	}
}

func TestTLSDisabledConfigurationAndMissingQueue(t *testing.T) {
	const id = "tls_0123456789abcdef0123456789abcdef"
	s := TLSService{Enabled: true, StateDir: t.TempDir()}
	for _, v := range []dto.TLSConfigurationUpdateDTO{{Mode: dto.TLSCertificateModeAutomatic}, {Mode: dto.TLSCertificateModeManual}} {
		if err := s.validate("APPLY", v, "admin"); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(s.StateDir, "inbox", "requests", id+".json"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Status(id); err != ErrJobMissing {
		t.Fatal(err)
	}
	wd := t.TempDir()
	t.Chdir(wd)
	if err := os.Remove(wd); err != nil {
		t.Fatal(err)
	}
	s.StateDir = "relative"
	if _, err := s.state(); err != ErrTLSUnavailable {
		t.Fatal(err)
	}
}

func TestTLSPublicationFailures(t *testing.T) {
	dir := t.TempDir()
	fd, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer fd.Close()
	if err := os.Mkdir(filepath.Join(dir, ".busy.tmp"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "blocked.json"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"busy", "blocked", "invalid"} {
		payload := map[string]any{"jobId": id}
		if id == "invalid" {
			payload["bad"] = make(chan int)
		}
		if err := publishTLS(fd, id, payload); err == nil {
			t.Fatal(id)
		}
		if id != "busy" {
			if _, err := os.Stat(filepath.Join(dir, "."+id+".tmp")); !os.IsNotExist(err) {
				t.Fatal(id, err)
			}
		}
	}
}

func TestTLSEnqueueRejectsUnavailableInvalidOrConflictingRequests(t *testing.T) {
	v := dto.TLSConfigurationUpdateDTO{Mode: dto.TLSCertificateModeManual, Enabled: true, Domain: "example.org"}
	s := TLSService{StateDir: t.TempDir()}
	if _, err := s.Enqueue("TEST_DOMAIN", v, "operator"); err != ErrTLSUnavailable {
		t.Fatal(err)
	}
	s.Enabled = true
	if _, err := s.Enqueue("APPLY", v, "operator"); err != ErrInvalidTLS {
		t.Fatal(err)
	}
	if err := s.validate("TEST_DOMAIN", v, "operator"); err != nil {
		t.Fatal(err)
	}
	fd, err := os.Open(s.StateDir)
	if err != nil {
		t.Fatal(err)
	}
	defer fd.Close()
	job := queued("tls_0123456789abcdef0123456789abcdef")
	path := filepath.Join(s.StateDir, "."+job.JobID+".tmp")
	if err := os.WriteFile(path, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := submitTLS(fd, job, "TEST_DOMAIN", v, "operator"); got != nil || !os.IsExist(err) {
		t.Fatal(got, err)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "existing" {
		t.Fatal(string(b), err)
	}
}
