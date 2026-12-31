package service

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/security/crypto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

func TestUpdatePreflightErrors(t *testing.T) {
	c := UpdateConfig{Enabled: true, StateDir: t.TempDir()}
	ctx := t.Context()
	const id = "upd_0123456789abcdef0123456789abcdef"
	if _, err := c.UpdateStatus("bad"); err != ErrUpdateRequest {
		t.Fatal(err)
	}
	if _, err := c.UpdateEvents(id, -1, 1); err != ErrUpdateRequest {
		t.Fatal(err)
	}
	if _, err := c.Releases(ctx, "bad"); err != ErrInvalidVersion {
		t.Fatal(err)
	}
	if _, err := c.Releases(ctx, ""); err != ErrReleaseSource {
		t.Fatal(err)
	}
	jobs := UpdateJobs{Config: c}
	if _, err := jobs.Approve(ctx, ctx, "admin", "ann_0123456789abcdef0123456789abcdef", "", nil); err != ErrReleaseSource {
		t.Fatal(err)
	}
	jobs.Config.StateDir = "relative"
	if _, err := jobs.Approve(ctx, ctx, "admin", "", id, nil); err != ErrUpdateState {
		t.Fatal(err)
	}
	if err := c.checkPending(); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(c.StateDir, "requests", id+".json"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(c.StateDir, "jobs"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.checkPending(); err != ErrUpdateState {
		t.Fatal(err)
	}
	if err := checkStagingSpace(filepath.Join(c.StateDir, "missing"), 1, syscall.Statfs); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if err := checkStagingSpace(c.StateDir, 1, func(string, *syscall.Statfs_t) error { return nil }); err != ErrUpdateSpace {
		t.Fatal(err)
	}
}

func TestUpdateRecordAndRejectionReadErrors(t *testing.T) {
	c := UpdateConfig{StateDir: t.TempDir()}
	const id = "upd_0123456789abcdef0123456789abcdef"
	dir := filepath.Join(c.StateDir, "staging", id)
	rejected := filepath.Join(c.StateDir, "requests", "rejected")
	for _, path := range []string{dir, rejected} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	job := dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "STAGING", RequestedAt: updateTime(), UpdatedAt: updateTime()}
	if err := writeUpdateStatus(dir, job); err != nil {
		t.Fatal(err)
	}
	tmp, err := os.CreateTemp(dir, "tmp")
	if err != nil {
		t.Fatal(err)
	}
	if err := tmp.Close(); err != nil {
		t.Fatal(err)
	}
	if err := publishUpdate(tmp, filepath.Join(dir, "status.json"), []byte("bad"), true); !errors.Is(err, os.ErrClosed) {
		t.Fatal(err)
	}
	if got, err := c.UpdateStatus(id); err != nil || got != job {
		t.Fatal(got, err)
	}
	view, err := c.overview(false, func(path string) ([]os.DirEntry, error) {
		if path != rejected {
			t.Fatal(path)
		}
		return nil, os.ErrPermission
	})
	if !errors.Is(err, os.ErrPermission) || view.LatestJob != nil {
		t.Fatal(view, err)
	}
}

func TestStagingStartupErrorsReleaseApprovalLock(t *testing.T) {
	for _, step := range []string{"space", "mkdir", "sync", "status", "monitor"} {
		t.Run(step, func(t *testing.T) {
			jobs := UpdateJobs{Config: UpdateConfig{StateDir: t.TempDir(), MonitorEnabled: true}}
			c := jobs.Config.stager()
			item := dto.OperatorAnnouncementDTO{UpdateManifest: &dto.OperatorUpdateManifestDTO{ArtifactSizeBytes: 1}}
			want := ErrUpdateState
			switch step {
			case "space":
				item.UpdateManifest.ArtifactSizeBytes = math.MaxInt64
				want = ErrUpdateSpace
			case "mkdir":
				c.mkdir = func(string, os.FileMode) error { return os.ErrPermission }
			case "sync":
				c.syncDir = func(string) error { return os.ErrPermission }
			case "status":
				c.status = func(string, dto.OperatorUpdateJobDTO) error { return os.ErrPermission }
			case "monitor":
				c.record = func(string, any) error { return os.ErrPermission }
			}
			job, err := jobs.startWith(c, t.Context(), "admin", item, "")
			if !errors.Is(err, want) || job.JobID != "" || step != "space" && !errors.Is(err, os.ErrPermission) {
				t.Fatal(job, err)
			}
			if !jobs.active.TryLock() {
				t.Fatal("approval lock held")
			}
			jobs.active.Unlock()
			if files, err := os.ReadDir(filepath.Join(c.StateDir, "requests")); err != nil || len(files) != 0 {
				t.Fatal(files, err)
			}
		})
	}
}

func TestStagingFailureBeforeAndAfterHostHandoff(t *testing.T) {
	const id = "upd_0123456789abcdef0123456789abcdef"
	data := []byte(strings.Repeat("x", 100))
	m := dto.OperatorUpdateManifestDTO{ArtifactSizeBytes: int64(len(data)), ArtifactSha256: crypto.SHA256(data)}
	job := dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "CHECKING", Percent: 5}
	for _, tc := range []struct {
		step   string
		phases []string
	}{
		{"initial", []string{"DOWNLOADING", "FAILED"}},
		{"failure status", []string{"DOWNLOADING", "FAILED"}},
		{"progress", []string{"DOWNLOADING", "DOWNLOADING", "FAILED"}},
		{"link", []string{"DOWNLOADING", "FAILED"}},
		{"remove", []string{"DOWNLOADING", "FAILED"}},
		{"sync", []string{"DOWNLOADING", "FAILED"}},
		{"staging", []string{"DOWNLOADING", "STAGING", "FAILED"}},
		{"request", []string{"DOWNLOADING", "STAGING", "FAILED"}},
		{"handoff status", []string{"DOWNLOADING", "STAGING", "AWAITING_HOST"}},
	} {
		t.Run(tc.step, func(t *testing.T) {
			cfg := UpdateConfig{StateDir: t.TempDir()}
			c := cfg.stager()
			dir := t.TempDir()
			var phases []string
			c.status = func(_ string, status dto.OperatorUpdateJobDTO) error {
				phases = append(phases, status.Phase)
				if tc.step == "initial" && status.Percent == 10 || tc.step == "failure status" && status.Phase == "FAILED" ||
					tc.step == "progress" && status.Percent == 35 || tc.step == "staging" && status.Phase == "STAGING" ||
					tc.step == "handoff status" && status.Phase == "AWAITING_HOST" {
					return os.ErrPermission
				}
				return nil
			}
			c.download = func(ctx context.Context, _, path string, _ int64, progress func(int64)) error {
				if tc.step == "initial" {
					t.Fatal("download started without durable status")
				}
				if tc.step == "failure status" {
					return os.ErrPermission
				}
				progress(1)
				if tc.step == "progress" {
					progress(50)
					if ctx.Err() != context.Canceled {
						t.Fatal("download not canceled")
					}
					progress(100)
				}
				return os.WriteFile(path, data, 0600)
			}
			switch tc.step {
			case "link":
				if err := os.WriteFile(filepath.Join(dir, "myscoutee.deb"), nil, 0600); err != nil {
					t.Fatal(err)
				}
			case "remove":
				c.remove = func(string) error { return os.ErrPermission }
			case "sync":
				c.syncDir = func(string) error { return os.ErrPermission }
			}
			requested := false
			c.record = func(path string, _ any) error {
				if path != filepath.Join(cfg.StateDir, "requests", id+".json") {
					t.Fatal(path)
				}
				if tc.step == "request" {
					return os.ErrPermission
				}
				requested = true
				return nil
			}
			c.stage(t.Context(), dir, job, m, "")
			if !slices.Equal(phases, tc.phases) || requested != (tc.step == "handoff status") {
				t.Fatal(phases, requested)
			}
			if _, err := os.Stat(filepath.Join(dir, ".artifact.part")); !os.IsNotExist(err) {
				t.Fatal("partial artifact retained", err)
			}
		})
	}
}
