package service

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

func TestApprovalBindsReleaseToVerifiedCatalog(t *testing.T) {
	c := releaseFixture(t, "test package")
	page, err := c.Releases(t.Context(), "")
	if err != nil || len(page.Items) != 1 {
		t.Fatal(err)
	}
	item := page.Items[0]
	id := item.AnnouncementID
	if _, err := c.approvedRelease(ReleasePage{}, id, "", ""); !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		change func(*dto.OperatorUpdateManifestDTO)
		want   error
	}{
		{"withdrawn", func(m *dto.OperatorUpdateManifestDTO) { m.Status = "WITHDRAWN" }, ErrReleaseChanged},
		{"version", func(m *dto.OperatorUpdateManifestDTO) { m.ManifestVersion = "other" }, ErrReleaseChanged},
		{"not configured", func(m *dto.OperatorUpdateManifestDTO) { m.PackageSigningKeyConfigured = false }, ErrReleaseChanged},
		{"key changed", func(m *dto.OperatorUpdateManifestDTO) { m.PackageSigningKeyMatches = false }, ErrReleaseChanged},
		{"unverified", func(m *dto.OperatorUpdateManifestDTO) { m.PackageSignatureVerified = false }, ErrReleaseChanged},
		{"digest", func(m *dto.OperatorUpdateManifestDTO) { m.ArtifactSha256 = "bad" }, ErrReleaseChanged},
		{"key id", func(m *dto.OperatorUpdateManifestDTO) { m.PackageSigningKeyID = "bad" }, ErrReleaseChanged},
		{"empty", func(m *dto.OperatorUpdateManifestDTO) { m.ArtifactSizeBytes = 0 }, ErrReleaseChanged},
		{"oversize", func(m *dto.OperatorUpdateManifestDTO) { m.ArtifactSizeBytes = c.MaxArtifactBytes + 1 }, ErrReleaseChanged},
		{"non release", func(m *dto.OperatorUpdateManifestDTO) { m.ReleaseVersion = "1.7.0-alpha" }, ErrUpdateRequest},
		{"channel", func(m *dto.OperatorUpdateManifestDTO) { m.Channel = "" }, ErrUpdateRequest},
		{"version overflow", func(m *dto.OperatorUpdateManifestDTO) { m.ReleaseVersion = strings.Repeat("9", 22) + ".1.1" }, ErrReleaseChanged},
		{"invalid minimum", func(m *dto.OperatorUpdateManifestDTO) { m.MinimumCompatibleVersion = "unknown" }, ErrReleaseChanged},
		{"invalid maximum", func(m *dto.OperatorUpdateManifestDTO) { m.MaximumCompatibleVersion = "unknown" }, ErrReleaseChanged},
		{"below minimum", func(m *dto.OperatorUpdateManifestDTO) { m.MinimumCompatibleVersion = "1.6.2" }, ErrReleaseChanged},
		{"above maximum", func(m *dto.OperatorUpdateManifestDTO) { m.MaximumCompatibleVersion = "1.6.0" }, ErrReleaseChanged},
		{"downgrade", func(m *dto.OperatorUpdateManifestDTO) { m.ReleaseVersion = "1.6.0" }, ErrReleaseChanged},
	} {
		t.Run(tc.name, func(t *testing.T) {
			copy := item
			m := *item.UpdateManifest
			tc.change(&m)
			copy.UpdateManifest = &m
			if _, err := c.approvedRelease(ReleasePage{Items: []dto.OperatorAnnouncementDTO{copy}}, id, "", ""); !errors.Is(err, tc.want) {
				t.Fatal(err)
			}
		})
	}
	for _, change := range []func(*dto.OperatorAnnouncementDTO){
		func(item *dto.OperatorAnnouncementDTO) { item.Kind = "GENERAL" },
		func(item *dto.OperatorAnnouncementDTO) { item.UpdateManifestHash = "bad" },
		func(item *dto.OperatorAnnouncementDTO) { item.UpdateManifest = nil },
	} {
		copy := item
		change(&copy)
		bad := ReleasePage{Items: []dto.OperatorAnnouncementDTO{copy}}
		for _, rollback := range []string{"", "upd_" + strings.Repeat("a", 32)} {
			if _, err := c.approvedRelease(bad, id, rollback, item.UpdateManifest.ArtifactSha256); !errors.Is(err, ErrReleaseChanged) {
				t.Fatal(err)
			}
		}
	}
	c.SoftwareVersion = "invalid"
	if _, err := c.approvedRelease(page, id, "", ""); !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
}

func TestUpdatePreflightRequiresIdleWorkerAndPrivateStaging(t *testing.T) {
	const id = "upd_fedcba9876543210fedcba9876543210"
	c := UpdateConfig{StateDir: t.TempDir(), Enabled: true}
	if err := c.readyToStage(1); err != nil {
		t.Fatal(err)
	}
	requests := filepath.Join(c.StateDir, "requests")
	jobs := filepath.Join(c.StateDir, "jobs")
	for _, file := range []string{"notes.json", id + ".tmp"} {
		if err := createRecord(filepath.Join(requests, file), "pending"); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range []string{"incomplete", id} {
		if err := os.Mkdir(filepath.Join(jobs, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := createRecord(filepath.Join(jobs, "state.json"), "ready"); err != nil {
		t.Fatal(err)
	}
	if err := c.readyToStage(1); err != nil {
		t.Fatal(err)
	}
	job := dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "STAGING"}
	dir := filepath.Join(jobs, id)
	for _, phase := range []string{"STAGING", "FAILED", "COMPLETED", "REJECTED", "RECOVERY_REQUIRED", ""} {
		job.Phase = phase
		if err := writeUpdateStatus(dir, job); err != nil {
			t.Fatal(err)
		}
		var want error
		switch phase {
		case "STAGING":
			want = ErrReleaseChanged
		case "":
			want = ErrUpdateState
		}
		if err := c.readyToStage(1); !errors.Is(err, want) {
			t.Error(phase, err)
		}
	}
	c.StateDir = "relative"
	if err := c.readyToStage(1); !errors.Is(err, ErrUpdateState) {
		t.Error(err)
	}
	for _, name := range []string{"staging", "jobs", "requests"} {
		for _, link := range []bool{false, true} {
			c.StateDir = t.TempDir()
			path := filepath.Join(c.StateDir, name)
			var err error
			if link {
				err = os.Symlink(t.TempDir(), path)
			} else {
				err = os.WriteFile(path, nil, 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err = c.readyToStage(1); !errors.Is(err, ErrUpdateState) {
				t.Error(name, err)
			}
		}
	}
}

func TestJobRecordErrorsDoNotPublishOrHoldApproval(t *testing.T) {
	dir := t.TempDir()
	job := dto.OperatorUpdateJobDTO{JobID: "upd_" + strings.Repeat("1", 32), SchemaVersion: 1, Phase: "CHECKING"}
	if err := createRecord(filepath.Join(dir, "bad.json"), make(chan int)); err == nil {
		t.Fatal("unencodable record")
	}
	if err := writeUpdateStatus(filepath.Join(dir, "missing"), job); err == nil {
		t.Fatal("unavailable status")
	}
	if err := syncDirectory(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("missing directory")
	}
	if err := os.Mkdir(filepath.Join(dir, "events.ndjson"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := writeUpdateStatus(dir, job); err == nil {
		t.Fatal("unwritable event history")
	}
	for _, path := range []string{dir, filepath.Join(dir, "missing"), filepath.Join(dir, "status.json")} {
		if verifiedArtifact(path, dto.OperatorUpdateManifestDTO{ArtifactSizeBytes: 1}) {
			t.Error(path)
		}
	}
	jobs := UpdateJobs{Config: UpdateConfig{StateDir: dir}}
	if _, err := jobs.Approve(t.Context(), t.Context(), "admin", "", "", nil); !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
	if _, err := jobs.Approve(t.Context(), t.Context(), strings.Repeat("x", 161), "", "", nil); !errors.Is(err, ErrUpdateRequest) {
		t.Fatal(err)
	}
	item := dto.OperatorAnnouncementDTO{UpdateManifest: &dto.OperatorUpdateManifestDTO{ArtifactSizeBytes: 1}}
	jobs.active.Lock()
	_, err := jobs.start(t.Context(), "admin", item, "")
	jobs.active.Unlock()
	if !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
	jobs.Config.StateDir = "relative"
	for range 2 {
		if _, err := jobs.start(t.Context(), "admin", item, ""); !errors.Is(err, ErrUpdateState) {
			t.Fatal(err)
		}
	}
	jobs.Config.StateDir = dir
	jobs.Config.StagingSafetyReserveBytes = -1
	if _, err := jobs.start(t.Context(), "admin", item, ""); !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
}
