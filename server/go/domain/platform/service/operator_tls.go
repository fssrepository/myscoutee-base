package service

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

type TLSService struct {
	Enabled, Demo bool
	StateDir      string
}

var jobID = regexp.MustCompile(`^tls_[a-f0-9]{32}$`)
var domainName = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`)
var ErrTLSUnavailable = errors.New("managed HTTPS is unavailable")
var ErrJobMissing = errors.New("TLS job not found")
var ErrInvalidTLS = errors.New("invalid TLS request")

func (s TLSService) state() (string, error) {
	dir := s.StateDir
	if dir == "" {
		dir = "/var/lib/myscoutee/tls"
	}
	dir, err := filepath.Abs(dir)
	if err != nil || filepath.Dir(dir) == "/" || !s.Enabled || s.Demo {
		return "", ErrTLSUnavailable
	}
	return dir, nil
}

func readTLS[T any](path string) (*T, error) {
	stat, err := os.Lstat(path)
	if os.IsNotExist(err) || err == nil && !stat.Mode().IsRegular() {
		return nil, nil
	}
	if err != nil || stat.Size() > 256*1024 {
		return nil, ErrTLSUnavailable
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 256*1024+1))
	if err != nil || len(b) > 256*1024 {
		return nil, ErrTLSUnavailable
	}
	var value T
	if err = json.Unmarshal(b, &value); err != nil {
		return nil, ErrTLSUnavailable
	}
	return &value, nil
}

func (s TLSService) Configuration() (dto.TLSConfigurationDTO, error) {
	if !s.Enabled || s.Demo {
		reason := "operator.configuration.tls.backend.unavailable"
		return dto.TLSConfigurationDTO{Capability: "BACKEND_UNAVAILABLE", UnavailableReason: &reason, Mode: dto.TLSCertificateModeAutomatic}, nil
	}
	dir, err := s.state()
	if err != nil {
		return dto.TLSConfigurationDTO{}, err
	}
	v, err := readTLS[dto.TLSConfigurationDTO](filepath.Join(dir, "runtime/configuration.json"))
	if err != nil {
		return dto.TLSConfigurationDTO{}, err
	}
	if v == nil {
		v = &dto.TLSConfigurationDTO{AutoRenew: true}
	}
	v.Capability = "AVAILABLE"
	v.UnavailableReason = nil
	if v.Mode == "" {
		v.Mode = dto.TLSCertificateModeAutomatic
	}
	v.Domain = normalizeEmail(v.Domain)
	v.ContactEmail = normalizeEmail(v.ContactEmail)
	for _, p := range []**string{&v.CertificateIssuer, &v.CertificateExpiresAt, &v.UpdatedAt} {
		if *p != nil {
			t := strings.TrimSpace(**p)
			if t == "" {
				*p = nil
			} else {
				*p = &t
			}
		}
	}
	return *v, nil
}

func queued(id string) dto.TLSJobDTO {
	msg := "operator.configuration.tls.job.queued"
	return dto.TLSJobDTO{JobID: id, Phase: dto.TLSJobPhaseQueued, Message: &msg, UpdatedAt: util.ISO(time.Now())}
}

func (s TLSService) Status(id string) (*dto.TLSJobDTO, error) {
	dir, err := s.state()
	if err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	if !jobID.MatchString(id) {
		return nil, ErrInvalidTLS
	}
	v, err := readTLS[dto.TLSJobDTO](filepath.Join(dir, "runtime/jobs", id, "status.json"))
	if err != nil {
		return nil, err
	}
	if v != nil {
		if v.JobID != id {
			return nil, ErrTLSUnavailable
		}
		return v, nil
	}
	if stat, err := os.Lstat(filepath.Join(dir, "inbox/requests", id+".json")); err == nil && stat.Mode().IsRegular() {
		q := queued(id)
		return &q, nil
	}
	return nil, ErrJobMissing
}

func (s TLSService) validate(action string, v dto.TLSConfigurationUpdateDTO, actor string) error {
	if action != "APPLY" && (action != "TEST_DOMAIN" && action != "TEST_CERTIFICATE" || !v.Enabled) {
		return ErrInvalidTLS
	}
	domain := normalizeEmail(v.Domain)
	email := normalizeEmail(v.ContactEmail)
	if actor == "" || strings.ContainsAny(actor, "\n\r") || util.Length(actor) > 160 || util.Length(v.Domain) > 253 || util.Length(v.ContactEmail) > 254 || util.Length(v.Certificate) > 131072 || util.Length(v.PrivateKey) > 131072 || v.Enabled && !domainName.MatchString(domain) {
		return ErrInvalidTLS
	}
	switch v.Mode {
	case dto.TLSCertificateModeAutomatic:
		if v.Enabled && !strings.Contains(email, "@") {
			return ErrInvalidTLS
		}
	case dto.TLSCertificateModeManual:
		hasCert := strings.TrimSpace(v.Certificate) != ""
		if v.AutoRenew || hasCert != (strings.TrimSpace(v.PrivateKey) != "") {
			return ErrInvalidTLS
		}
		installed, err := s.Configuration()
		if err != nil {
			return err
		}
		reusable := installed.CertificateConfigured && installed.Mode == dto.TLSCertificateModeManual && installed.Domain == domain
		if v.Enabled && action != "TEST_DOMAIN" && !hasCert && !reusable {
			return ErrInvalidTLS
		}
	default:
		return ErrInvalidTLS
	}
	return nil
}

func (s TLSService) Enqueue(action string, v dto.TLSConfigurationUpdateDTO, actor string) (*dto.TLSJobDTO, error) {
	root, err := s.state()
	if err != nil {
		return nil, err
	}
	actor = strings.TrimSpace(actor)
	if err := s.validate(action, v, actor); err != nil {
		return nil, err
	}
	dir := filepath.Join(root, "inbox/requests")
	fd, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, ErrTLSUnavailable
	}
	defer fd.Close()
	var random [16]byte
	rand.Read(random[:])
	job := queued("tls_" + hex.EncodeToString(random[:]))
	trim := strings.TrimSpace
	payload := map[string]any{"schemaVersion": 1, "jobId": job.JobID, "action": action, "requestedAt": job.UpdatedAt, "requestedBy": actor, "configuration": map[string]any{"enabled": v.Enabled, "mode": v.Mode, "domain": trim(v.Domain), "contactEmail": trim(v.ContactEmail), "autoRenew": v.AutoRenew, "certificate": trim(v.Certificate), "privateKey": trim(v.PrivateKey)}}
	tmp := filepath.Join(dir, "."+job.JobID+".tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp)
	err = json.NewEncoder(f).Encode(payload)
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return nil, err
	}
	if err = os.Rename(tmp, filepath.Join(dir, job.JobID+".json")); err != nil {
		return nil, err
	}
	if err = fd.Sync(); err != nil {
		return nil, err
	}
	return &job, nil
}
