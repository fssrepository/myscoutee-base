package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/security/crypto"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

var ErrUpdateSpace = errors.New("insufficient staging space")

// A single operator approval owns the download until the host takes over.
type UpdateJobs struct {
	Config UpdateConfig
	active sync.Mutex
}

func updateTime() string { return time.Now().UTC().Format(time.RFC3339) }

func updateHex(n int) string {
	data := make([]byte, n)
	rand.Read(data)
	return hex.EncodeToString(data)
}

func syncDirectory(path string) error {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func writeAndClose(f *os.File, data []byte) error {
	_, err := f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

func writeUpdate(path string, data []byte, replace bool) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".update-*.tmp")
	if err != nil {
		return err
	}
	return publishUpdate(f, path, data, replace)
}

func publishUpdate(f *os.File, path string, data []byte, replace bool) error {
	defer os.Remove(f.Name())
	err := writeAndClose(f, data)
	if err != nil {
		return err
	}
	if replace {
		err = os.Rename(f.Name(), path)
	} else {
		err = os.Link(f.Name(), path)
	}
	if err != nil {
		return err
	}
	return syncDirectory(filepath.Dir(path))
}

func writeRecord(path string, v any, replace bool) ([]byte, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return data, writeUpdate(path, data, replace)
}

func createRecord(path string, v any) error {
	_, err := writeRecord(path, v, false)
	return err
}

func writeUpdateStatus(dir string, job dto.OperatorUpdateJobDTO) error {
	data, err := writeRecord(filepath.Join(dir, "status.json"), job, true)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, "events.ndjson"), os.O_CREATE|os.O_APPEND|os.O_WRONLY|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	return writeAndClose(f, append(data, '\n'))
}

func (c UpdateConfig) readyToStage(size int64) error {
	if !filepath.IsAbs(c.StateDir) {
		return ErrUpdateState
	}
	for _, name := range []string{"", "staging", "jobs", "requests"} {
		dir := filepath.Join(c.StateDir, name)
		if os.MkdirAll(dir, 0700) != nil || updateDirectory(dir) != nil {
			return ErrUpdateState
		}
	}
	if err := c.checkPending(); err != nil {
		return err
	}
	if size < 1 || c.StagingSafetyReserveBytes < 0 || size > math.MaxInt64-c.StagingSafetyReserveBytes {
		return ErrReleaseChanged
	}
	return checkStagingSpace(filepath.Join(c.StateDir, "staging"), size+c.StagingSafetyReserveBytes, syscall.Statfs)
}

func (c UpdateConfig) checkPending() error {
	requests, err := os.ReadDir(filepath.Join(c.StateDir, "requests"))
	if err != nil {
		return err
	}
	for _, f := range requests {
		if f.Type().IsRegular() && strings.HasPrefix(f.Name(), "upd_") && strings.HasSuffix(f.Name(), ".json") {
			return ErrReleaseChanged
		}
	}
	jobs := filepath.Join(c.StateDir, "jobs")
	entries, err := updateEntries(jobs)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if !e.IsDir() || !updateJobID.MatchString(e.Name()) {
			continue
		}
		job, err := readUpdateJob(jobs, e.Name())
		if err == ErrUpdateMissing {
			continue
		}
		if err != nil {
			return err
		}
		if !terminalUpdate(job.Phase) {
			return ErrReleaseChanged
		}
	}
	return nil
}

func checkStagingSpace(path string, required int64, statfs func(string, *syscall.Statfs_t) error) error {
	var fs syscall.Statfs_t
	if err := statfs(path, &fs); err != nil {
		return err
	}
	if fs.Bsize <= 0 || fs.Bavail < uint64(1+(required-1)/fs.Bsize) {
		return ErrUpdateSpace
	}
	return nil
}

// Keep staging operations local to the job so concurrent approvals never share
// mutable download or publication state.
type updateStager struct {
	UpdateConfig
	mkdir           func(string, os.FileMode) error
	syncDir, remove func(string) error
	status          func(string, dto.OperatorUpdateJobDTO) error
	record          func(string, any) error
	download        func(context.Context, string, string, int64, func(int64)) error
}

func (c UpdateConfig) stager() updateStager {
	return updateStager{UpdateConfig: c, mkdir: os.Mkdir, syncDir: syncDirectory, remove: os.Remove, status: writeUpdateStatus, record: createRecord, download: c.Download}
}

// The caller may only select an announcement ID or a retained rollback. Package
// details always come from the newly verified catalog.
func (j *UpdateJobs) Approve(ctx, workerCtx context.Context, actor, announcementID, rollback string, notify func(ReleasePage) error) (dto.OperatorUpdateJobDTO, error) {
	c := j.Config
	var empty dto.OperatorUpdateJobDTO
	actor = strings.TrimSpace(actor)
	if actor == "" || strings.ContainsAny(actor, "\n\r") || util.Length(actor) > 160 {
		return empty, ErrUpdateRequest
	}
	if !c.Enabled {
		return empty, ErrReleaseChanged
	}
	var version, digest string
	announcementID = strings.TrimSpace(announcementID)
	if rollback != "" {
		rollback = strings.TrimSpace(rollback)
		if !updateJobID.MatchString(rollback) {
			return empty, ErrUpdateRequest
		}
		if err := updateDirectory(c.StateDir); err != nil {
			return empty, err
		}
		point := c.rollbackPoint()
		if point == nil || point.JobID != rollback {
			return empty, ErrReleaseChanged
		}
		version, digest = point.TargetVersion, point.ArtifactSha256
	} else if !api.ValidAnnouncementID(announcementID) {
		return empty, ErrUpdateRequest
	}
	page, err := c.Releases(ctx, version)
	if err != nil {
		return empty, err
	}
	if rollback == "" && notify != nil {
		if err := notify(page); err != nil {
			return empty, ErrUpdateState
		}
	}
	item, err := c.approvedRelease(page, announcementID, rollback, digest)
	if err != nil {
		return empty, err
	}
	return j.start(workerCtx, actor, item, rollback)
}

// Select the exact catalog entry before creating any job or staging directory.
func (c UpdateConfig) approvedRelease(page ReleasePage, announcementID, rollback, digest string) (dto.OperatorAnnouncementDTO, error) {
	var empty dto.OperatorAnnouncementDTO
	if len(page.Items) != 1 {
		return empty, ErrReleaseChanged
	}
	item := page.Items[0]
	m := item.UpdateManifest
	if rollback == "" && item.AnnouncementID != announcementID || rollback != "" && (m == nil || m.ArtifactSha256 != digest) {
		return empty, ErrReleaseChanged
	}
	if item.Kind != "UPDATE" || m == nil || m.Status != "AVAILABLE" || m.ManifestVersion != api.ManifestVersion ||
		!m.PackageSigningKeyConfigured || !m.PackageSigningKeyMatches || !m.PackageSignatureVerified || !crypto.ValidHash(item.UpdateManifestHash) ||
		!crypto.ValidHash(m.ArtifactSha256) || !api.ValidSigningKeyID(m.PackageSigningKeyID) || m.ArtifactSizeBytes < 1 || m.ArtifactSizeBytes > c.MaxArtifactBytes {
		return empty, ErrReleaseChanged
	}
	if !releaseVersion.MatchString(m.ReleaseVersion) || !releaseChannel.MatchString(m.Channel) {
		return empty, ErrUpdateRequest
	}
	current, e1 := api.ParseVersion(strings.TrimSpace(c.SoftwareVersion))
	target, e2 := api.ParseVersion(m.ReleaseVersion)
	minimum, e3 := api.ParseVersion(m.MinimumCompatibleVersion)
	maximum, e4 := api.ParseVersion(m.MaximumCompatibleVersion)
	if e1 != nil || e2 != nil || e3 != nil || e4 != nil || rollback == "" && (current.Compare(minimum) < 0 || current.Compare(maximum) > 0 || target.Compare(current) <= 0) {
		return empty, ErrReleaseChanged
	}
	return item, nil
}

func (j *UpdateJobs) start(workerCtx context.Context, actor string, item dto.OperatorAnnouncementDTO, rollback string) (job dto.OperatorUpdateJobDTO, err error) {
	return j.startWith(j.Config.stager(), workerCtx, actor, item, rollback)
}

func (j *UpdateJobs) startWith(c updateStager, workerCtx context.Context, actor string, item dto.OperatorAnnouncementDTO, rollback string) (job dto.OperatorUpdateJobDTO, err error) {
	m := item.UpdateManifest
	var empty dto.OperatorUpdateJobDTO
	defer func() {
		if err != nil && !errors.Is(err, ErrReleaseChanged) && !errors.Is(err, ErrUpdateSpace) {
			err = errors.Join(ErrUpdateState, err)
		}
	}()
	if !j.active.TryLock() {
		return empty, ErrReleaseChanged
	}
	started := false
	defer func() {
		if !started {
			j.active.Unlock()
		}
	}()
	if err := c.readyToStage(m.ArtifactSizeBytes); err != nil {
		return empty, err
	}
	id := "upd_" + updateHex(16)
	stage := filepath.Join(c.StateDir, "staging", id)
	if err := c.mkdir(stage, 0700); err != nil {
		return empty, err
	}
	if err := c.syncDir(filepath.Dir(stage)); err != nil {
		return empty, err
	}
	now := updateTime()
	job = dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "CHECKING", Percent: 5, Message: "Checking the signed update manifest.",
		RequestedAt: now, UpdatedAt: now, RequestedBy: actor, CurrentVersion: strings.TrimSpace(c.SoftwareVersion),
		ManifestHash: item.UpdateManifestHash, TargetVersion: m.ReleaseVersion, Channel: m.Channel, ArtifactSha256: m.ArtifactSha256}
	if err := c.status(stage, job); err != nil {
		return empty, err
	}
	var token *string
	if c.MonitorEnabled {
		token = new(updateHex(32))
		if err := c.record(filepath.Join(stage, "monitor.json"), map[string]any{"jobId": id, "tokenSha256": crypto.SHA256([]byte(*token))[7:], "expiresAt": time.Now().Add(time.Hour).Unix()}); err != nil {
			return empty, err
		}
	}
	started = true
	go func(initial dto.OperatorUpdateJobDTO) {
		defer j.active.Unlock()
		c.stage(workerCtx, stage, initial, *m, rollback)
	}(job)
	job.MonitorToken = token
	return job, nil
}

func (c updateStager) stage(ctx context.Context, dir string, job dto.OperatorUpdateJobDTO, m dto.OperatorUpdateManifestDTO, rollback string) {
	partial := filepath.Join(dir, ".artifact.part")
	status := func(phase string, percent int32, message string) error {
		job.Phase, job.Percent, job.Message, job.UpdatedAt = phase, percent, message, updateTime()
		return c.status(dir, job)
	}
	published := false
	defer func() {
		if !published {
			os.Remove(partial)
			if status("FAILED", 100, "The verified update could not be staged.") != nil {
				log.Print("cannot record update staging failure")
			}
		}
	}()
	const message = "Downloading the registry-signed Debian package."
	if status("DOWNLOADING", 10, message) != nil {
		return
	}
	var progressErr error
	downloadCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	err := c.download(downloadCtx, m.ArtifactURL, partial, m.ArtifactSizeBytes, func(written int64) {
		percent := 10 + int32(50*float64(written)/float64(m.ArtifactSizeBytes))
		if percent >= job.Percent+5 && progressErr == nil {
			if progressErr = status("DOWNLOADING", percent, message); progressErr != nil {
				cancel()
			}
		}
	})
	if err != nil || progressErr != nil || !verifiedArtifact(partial, m) {
		return
	}
	if os.Link(partial, filepath.Join(dir, "myscoutee.deb")) != nil || c.remove(partial) != nil || c.syncDir(dir) != nil {
		return
	}
	if status("STAGING", 65, "Publishing the verified package to the local update helper.") != nil {
		return
	}
	var prior *string
	if rollback != "" {
		prior = &rollback
	}
	request := map[string]any{
		"schema_version": 1, "job_id": job.JobID, "requested_at": job.RequestedAt, "requested_by": job.RequestedBy,
		"manifest_hash": job.ManifestHash, "release_version": m.ReleaseVersion, "channel": m.Channel,
		"artifact_name": "myscoutee.deb", "artifact_size_bytes": m.ArtifactSizeBytes, "artifact_sha256": m.ArtifactSha256,
		"package_signing_key_id": m.PackageSigningKeyID, "package_signature": m.PackageSignature, "rollback_job_id": prior,
	}
	if c.record(filepath.Join(c.StateDir, "requests", job.JobID+".json"), request) != nil {
		return
	}
	published = true
	if status("AWAITING_HOST", 70, "Waiting for the local privileged update helper.") != nil {
		log.Print("cannot record update handoff")
	}
}

func verifiedArtifact(path string, m dto.OperatorUpdateManifestDTO) bool {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	if size, ok := regularSize(f); !ok || size != m.ArtifactSizeBytes {
		return false
	}
	hash := sha256.New()
	n, err := io.Copy(hash, f)
	return err == nil && n == m.ArtifactSizeBytes && "sha256:"+hex.EncodeToString(hash.Sum(nil)) == m.ArtifactSha256
}
