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

func writeUpdate(path string, data []byte, replace bool) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".update-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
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
	return syncDirectory(dir)
}

func createRecord(path string, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writeUpdate(path, data, false)
}

func writeUpdateStatus(dir string, job dto.OperatorUpdateJobDTO) error {
	data, err := json.Marshal(job)
	if err != nil {
		return err
	}
	if err = writeUpdate(filepath.Join(dir, "status.json"), data, true); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, "events.ndjson"), os.O_CREATE|os.O_APPEND|os.O_WRONLY|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	if _, err = f.Write(append(data, '\n')); err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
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
	if size < 1 || c.StagingSafetyReserveBytes < 0 || size > math.MaxInt64-c.StagingSafetyReserveBytes {
		return ErrReleaseChanged
	}
	var fs syscall.Statfs_t
	if err := syscall.Statfs(filepath.Join(c.StateDir, "staging"), &fs); err != nil {
		return err
	}
	if fs.Bsize <= 0 || fs.Bavail < uint64(1+(size+c.StagingSafetyReserveBytes-1)/fs.Bsize) {
		return ErrUpdateSpace
	}
	return nil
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
	return j.start(workerCtx, actor, item, rollback)
}

func (j *UpdateJobs) start(workerCtx context.Context, actor string, item dto.OperatorAnnouncementDTO, rollback string) (job dto.OperatorUpdateJobDTO, err error) {
	c, m := j.Config, item.UpdateManifest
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
	if err := os.Mkdir(stage, 0700); err != nil {
		return empty, err
	}
	if err := syncDirectory(filepath.Dir(stage)); err != nil {
		return empty, err
	}
	now := updateTime()
	job = dto.OperatorUpdateJobDTO{SchemaVersion: 1, JobID: id, Phase: "CHECKING", Percent: 5, Message: "Checking the signed update manifest.",
		RequestedAt: now, UpdatedAt: now, RequestedBy: actor, CurrentVersion: strings.TrimSpace(c.SoftwareVersion),
		ManifestHash: item.UpdateManifestHash, TargetVersion: m.ReleaseVersion, Channel: m.Channel, ArtifactSha256: m.ArtifactSha256}
	if err := writeUpdateStatus(stage, job); err != nil {
		return empty, err
	}
	var token *string
	if c.MonitorEnabled {
		token = new(updateHex(32))
		if err := createRecord(filepath.Join(stage, "monitor.json"), map[string]any{"jobId": id, "tokenSha256": crypto.SHA256([]byte(*token))[7:], "expiresAt": time.Now().Add(time.Hour).Unix()}); err != nil {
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

func (c UpdateConfig) stage(ctx context.Context, dir string, job dto.OperatorUpdateJobDTO, m dto.OperatorUpdateManifestDTO, rollback string) {
	partial := filepath.Join(dir, ".artifact.part")
	status := func(phase string, percent int32, message string) error {
		job.Phase, job.Percent, job.Message, job.UpdatedAt = phase, percent, message, updateTime()
		return writeUpdateStatus(dir, job)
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
	err := c.Download(downloadCtx, m.ArtifactURL, partial, m.ArtifactSizeBytes, func(written int64) {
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
	if os.Link(partial, filepath.Join(dir, "myscoutee.deb")) != nil || os.Remove(partial) != nil || syncDirectory(dir) != nil {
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
	if createRecord(filepath.Join(c.StateDir, "requests", job.JobID+".json"), request) != nil {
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
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() != m.ArtifactSizeBytes {
		return false
	}
	hash := sha256.New()
	n, err := io.Copy(hash, f)
	return err == nil && n == m.ArtifactSizeBytes && "sha256:"+hex.EncodeToString(hash.Sum(nil)) == m.ArtifactSha256
}
