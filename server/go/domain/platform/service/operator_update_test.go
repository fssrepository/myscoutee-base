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

func TestReleaseUsesInstalledVariant(t *testing.T) {
	cfg := DefaultUpdateConfig()
	rows := []publishedRelease{
		{Tag: "v1.6.2", Assets: []releaseAsset{{Name: "myscoutee_1.6.2-rust_amd64.deb"}}},
		{Tag: "v1.6.1", Assets: []releaseAsset{{Name: "myscoutee_1.6.1-java_all.deb"}, {Name: "myscoutee_1.6.1-go_amd64.deb"}}},
		{Tag: "v1.6.0", Assets: []releaseAsset{{Name: "myscoutee-template_1.6.0-go_amd64.deb"}}},
		{Tag: "v1.5.2", Assets: []releaseAsset{{Name: "myscoutee_1.5.2_amd64.deb"}}},
	}
	selected, err := cfg.selectRelease(rows, "")
	if err != nil || selected != &rows[1] {
		t.Fatalf("selected %v: %v", selected, err)
	}
	for _, tag := range []string{"1.6.2", "1.6.0", "1.5.2"} {
		if selected, err := cfg.selectRelease(rows, tag); err != nil || selected != nil {
			t.Fatalf("wrong rollback %s: %v %v", tag, selected, err)
		}
	}
}

func TestUpdateEvents(t *testing.T) {
	c := UpdateConfig{StateDir: filepath.Join(t.TempDir(), "state")}
	const id = "upd_fedcba9876543210fedcba9876543210"
	if _, err := c.UpdateStatus(id); !errors.Is(err, ErrUpdateMissing) {
		t.Fatal(err)
	}
	if _, err := os.Stat(c.StateDir); !os.IsNotExist(err) {
		t.Fatal("lookup created update state")
	}
	for name, phase := range map[string]string{"staging": "VERIFYING", "jobs": "RECOVERY_REQUIRED"} {
		dir := filepath.Join(c.StateDir, name, id)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		row := `{"schemaVersion":1,"jobId":"` + id + `","phase":"` + phase + `","requestedAt":"2026-07-28T19:31:00Z","updatedAt":"2026-07-28T19:32:00Z"}`
		if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(row), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "events.ndjson"), []byte(row+"\n{"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	overview, err := c.Overview(false)
	if err != nil || overview.Enabled || overview.LatestJob == nil || overview.LatestJob.Phase != "RECOVERY_REQUIRED" {
		t.Fatal("wrong durable status", err)
	}
	events, err := c.UpdateEvents(id, 1, 10)
	if err != nil || len(events.Items) != 1 || events.NextAfter != 2 || events.Items[0].Status.Phase != "RECOVERY_REQUIRED" || !events.Terminal {
		t.Fatal("incorrect resumed events", err)
	}
	demo, err := c.Overview(true)
	if err != nil || demo.LatestJob != nil {
		t.Fatal("demo exposed job", err)
	}
}

func TestOverviewSelectsLatestDurableJob(t *testing.T) {
	root := t.TempDir()
	c := UpdateConfig{StateDir: root, Enabled: true}
	const now = "2026-07-28T19:31:00Z"
	const later = "2026-07-28T19:32:00Z"
	put := func(kind, digit, requested, updated string) {
		t.Helper()
		id := "upd_" + strings.Repeat(digit, 32)
		dir := filepath.Join(root, kind, id)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		job := dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "VERIFYING", UpdatedAt: updated, RequestedAt: requested}
		if err := writeUpdateStatus(dir, job); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct{ kind, digit, requested, updated, want string }{
		{"staging", "a", now, now, "a"},
		{"staging", "b", now, now, "b"},
		{"jobs", "0", now, now, "0"},
		{"staging", "c", now, later, "c"},
		{"jobs", "1", later, later, "1"},
		{"jobs", "f", "invalid", later, "1"},
		{"jobs", "e", later, "invalid", "1"},
		{"jobs", "invalid", later, later, "1"},
	} {
		put(tc.kind, tc.digit, tc.requested, tc.updated)
		view, err := c.Overview(false)
		if err != nil || !view.Enabled || view.LatestJob == nil || view.LatestJob.JobID != "upd_"+strings.Repeat(tc.want, 32) {
			t.Fatal(tc, view.LatestJob, err)
		}
	}
	if err := c.readyToStage(1); !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
}

func TestUpdateStateFilesAndCursorBounds(t *testing.T) {
	const id = "upd_0123456789abcdef0123456789abcdef"
	c := UpdateConfig{StateDir: "relative"}
	if _, err := c.Overview(false); !errors.Is(err, ErrUpdateState) {
		t.Fatal(err)
	}
	if err := c.readyToStage(1); !errors.Is(err, ErrUpdateState) {
		t.Fatal(err)
	}
	c.StateDir = filepath.Join(t.TempDir(), "state")
	if view, err := c.Overview(false); err != nil || view.LatestJob != nil {
		t.Fatal(view, err)
	}
	if _, err := c.UpdateEvents(id, 0, 1); !errors.Is(err, ErrUpdateMissing) {
		t.Fatal(err)
	}
	dir := filepath.Join(c.StateDir, "staging", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UpdateEvents(id, 0, 1); !errors.Is(err, ErrUpdateMissing) {
		t.Fatal(err)
	}
	job := dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "DOWNLOADING", Percent: 10, UpdatedAt: "2026-07-28T19:31:00Z"}
	write := func(file, data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, file), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, edit := range []func(*dto.OperatorUpdateJobDTO){
		func(j *dto.OperatorUpdateJobDTO) { j.SchemaVersion = 0 },
		func(j *dto.OperatorUpdateJobDTO) { j.JobID = "other" },
		func(j *dto.OperatorUpdateJobDTO) { j.Phase = " " },
		func(j *dto.OperatorUpdateJobDTO) { j.Percent = -1 },
		func(j *dto.OperatorUpdateJobDTO) { j.Percent = 101 },
	} {
		invalid := job
		edit(&invalid)
		data, err := json.Marshal(invalid)
		if err != nil {
			t.Fatal(err)
		}
		write("status.json", string(data))
		if _, err := c.UpdateStatus(id); !errors.Is(err, ErrUpdateState) {
			t.Fatal(invalid, err)
		}
	}
	write("status.json", strings.Repeat("x", 65537))
	if _, err := c.UpdateStatus(id); !errors.Is(err, ErrUpdateState) {
		t.Fatal(err)
	}
	if view, err := c.Overview(false); err != nil || view.LatestJob != nil {
		t.Fatal(view, err)
	}
	write("events.ndjson", "\n")
	if err := writeUpdateStatus(dir, job); err != nil {
		t.Fatal(err)
	}
	for i, change := range []func(){func() { job.Percent++ }, func() { job.UpdatedAt = "2026-07-28T19:31:01Z" }, func() { job.Phase = "FAILED" }} {
		change()
		raw, err := json.Marshal(job)
		if err != nil {
			t.Fatal(err)
		}
		write("status.json", string(raw))
		page, err := c.UpdateEvents(id, int64(i+1), 1)
		if err != nil || len(page.Items) != 1 || *page.Items[0].Status != job || page.NextAfter != int64(i+2) {
			t.Fatal(page, err)
		}
		if err := writeUpdateStatus(dir, job); err != nil {
			t.Fatal(err)
		}
	}
	page, err := c.UpdateEvents(id, 20, 1)
	if err != nil || page.NextAfter != 4 || len(page.Items) != 0 || !page.Terminal {
		t.Fatal(page, err)
	}
	write("events.ndjson", strings.Repeat("\n", 10001))
	if _, err := c.UpdateEvents(id, 0, 1); !errors.Is(err, ErrUpdateState) {
		t.Fatal(err)
	}
}

func TestRollbackPinsTargetArtifactAndPriorJob(t *testing.T) {
	cfg := releaseFixture(t, "test package")
	cfg.SoftwareVersion = "1.7.0"
	cfg.MonitorEnabled = false
	page, err := cfg.Releases(t.Context(), "1.6.2")
	if err != nil {
		t.Fatal(err)
	}
	item := page.Items[0]
	const prior = "upd_0123456789abcdef0123456789abcdef"
	dir := filepath.Join(cfg.StateDir, "runtime")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	save := func(v dto.OperatorRollbackDTO) {
		t.Helper()
		data, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "recovery.json"), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	point := dto.OperatorRollbackDTO{JobID: prior, FromVersion: cfg.SoftwareVersion, TargetVersion: "1.6.2", ArtifactSha256: item.UpdateManifest.ArtifactSha256}
	for _, change := range []func(*dto.OperatorRollbackDTO){
		func(p *dto.OperatorRollbackDTO) { p.FromVersion = "1.5.0" },
		func(p *dto.OperatorRollbackDTO) { p.TargetVersion = "not-a-version" },
		func(p *dto.OperatorRollbackDTO) { p.JobID = "invalid" },
		func(p *dto.OperatorRollbackDTO) { p.ArtifactSha256 = "invalid" },
	} {
		p := point
		change(&p)
		save(p)
		if cfg.rollbackPoint() != nil {
			t.Fatal(p)
		}
	}
	jobs := UpdateJobs{Config: cfg}
	save(point)
	if _, err := jobs.Approve(t.Context(), t.Context(), "admin", "", "upd_0123456789abcdef0123456789abcdee", nil); err != ErrReleaseChanged {
		t.Fatal(err)
	}
	bad := point
	bad.ArtifactSha256 = "sha256:" + strings.Repeat("0", 64)
	save(bad)
	if _, err := jobs.Approve(t.Context(), t.Context(), "operator", "", prior, nil); !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
	save(point)
	if view, err := cfg.Overview(false); err != nil || view.Rollback == nil || *view.Rollback != point {
		t.Fatal(view, err)
	}
	jobs.active.Lock()
	_, err = jobs.Approve(t.Context(), t.Context(), "operator", "", prior, nil)
	jobs.active.Unlock()
	if !errors.Is(err, ErrReleaseChanged) {
		t.Fatal(err)
	}
	job, err := jobs.Approve(t.Context(), t.Context(), "operator", "", prior, func(ReleasePage) error { t.Fatal("rollback sent new-release notification"); return nil })
	if err != nil || job.MonitorToken != nil {
		t.Fatal(job, err)
	}
	jobs.active.Lock()
	jobs.active.Unlock()
	data, err := os.ReadFile(filepath.Join(cfg.StateDir, "requests", job.JobID+".json"))
	var receipt map[string]any
	if err != nil || json.Unmarshal(data, &receipt) != nil || receipt["rollback_job_id"] != prior || receipt["artifact_sha256"] != point.ArtifactSha256 {
		t.Fatal(receipt, err)
	}
}

func TestUpdateReadRejectsUnsafeStateAndOversizeEvents(t *testing.T) {
	const id = "upd_fedcba9876543210fedcba9876543210"
	c := UpdateConfig{StateDir: t.TempDir()}
	for _, tc := range []struct {
		id    string
		limit int
	}{{"bad", 1}, {id, 0}, {id, 101}} {
		if _, err := c.UpdateEvents(tc.id, 0, tc.limit); err != ErrUpdateRequest {
			t.Fatal(err)
		}
	}
	jobs := filepath.Join(c.StateDir, "jobs")
	if err := os.WriteFile(jobs, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Overview(false); err != ErrUpdateState {
		t.Fatal("non-directory jobs", err)
	}
	if err := os.Remove(jobs); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(jobs, id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "events.ndjson")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, 16<<20+1); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UpdateEvents(id, 0, 1); err != ErrUpdateState {
		t.Fatal("oversized events", err)
	}
	if err := os.Symlink(path, filepath.Join(dir, "status.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UpdateStatus(id); err != ErrUpdateMissing {
		t.Fatal("followed status symlink", err)
	}
	c.StateDir = filepath.Join(c.StateDir, "missing")
	if _, err := c.UpdateEvents(id, 0, 1); err != ErrUpdateMissing {
		t.Fatal(err)
	}
}

func TestReleaseSourceAndArtifactPreflight(t *testing.T) {
	c := DefaultUpdateConfig()
	c.TLSCA = filepath.Join(t.TempDir(), "ca")
	target := filepath.Join(t.TempDir(), "package.deb")
	const valid = "https://example.test/package.deb"
	for _, tc := range []struct {
		url  string
		size int64
	}{
		{"%zz", 1}, {"http://example.test/package.deb", 1}, {"https:///package.deb", 1}, {"https://user@example.test/package.deb", 1},
		{valid + "#fragment", 1}, {valid + "#", 1}, {valid + ".zip", 1}, {valid, 0}, {valid, c.MaxArtifactBytes + 1},
	} {
		if err := c.Download(t.Context(), tc.url, target, tc.size, nil); err == nil || err.Error() != "invalid signed update URL or size" {
			t.Fatal(tc, err)
		}
	}
	if err := c.Download(t.Context(), valid, target, 1, nil); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("created target before trust validation")
	}
	for _, size := range []int{32, 65537} {
		if err := os.WriteFile(c.TLSCA, make([]byte, size), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := c.Client(); err == nil {
			t.Fatal("invalid release CA accepted")
		}
	}
	if _, err := c.Releases(t.Context(), ""); err == nil {
		t.Fatal("invalid CA allowed")
	}
	for _, apiOrigin := range []bool{false, true} {
		bad := c
		if apiOrigin {
			bad.ReleaseAPIOrigin = "http://api.example.test"
		} else {
			bad.ReleaseDownloadOrigin = "http://download.example.test"
		}
		if _, err := bad.Releases(t.Context(), ""); err != errUnverified {
			t.Fatal("invalid source", err)
		}
		if _, err := bad.readCatalog(t.Context(), nil, valid, 1); err != errUnverified {
			t.Fatal(err)
		}
	}
}

func TestUpdateEventsWithoutHistoryAndWithFullPage(t *testing.T) {
	const id = "upd_0123456789abcdef0123456789abcdef"
	c := UpdateConfig{StateDir: t.TempDir()}
	dir := filepath.Join(c.StateDir, "staging", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	job := dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "CHECKING", RequestedAt: updateTime(), UpdatedAt: updateTime()}
	if err := createRecord(filepath.Join(dir, "status.json"), job); err != nil {
		t.Fatal(err)
	}
	page, err := c.UpdateEvents(id, 0, 1)
	if err != nil || page.NextAfter != 1 || len(page.Items) != 1 || *page.Items[0].Status != job {
		t.Fatal(page, err)
	}
	for _, phase := range []string{"CHECKING", "DOWNLOADING"} {
		job.Phase = phase
		if err := writeUpdateStatus(dir, job); err != nil {
			t.Fatal(err)
		}
	}
	page, err = c.UpdateEvents(id, 0, 1)
	if err != nil || page.NextAfter != 1 || len(page.Items) != 1 || page.Items[0].Status.Phase != "CHECKING" {
		t.Fatal(page, err)
	}
	rejected := filepath.Join(c.StateDir, "requests", "rejected")
	if err := os.MkdirAll(rejected, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(c.StateDir, "runtime"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{filepath.Join(c.StateDir, "runtime", "recovery.json"), filepath.Join(rejected, "other.json"), filepath.Join(dir, "..", "file")} {
		if err := os.WriteFile(p, []byte("{"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	view, err := c.Overview(false)
	if err != nil || view.Rollback != nil || view.LatestJob == nil || *view.LatestJob != job {
		t.Fatal(view, err)
	}
}
