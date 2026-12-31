package service

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/security/crypto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

var (
	updateJobID      = regexp.MustCompile("^upd_[0-9a-f]{32}$")
	releaseVersion   = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-qa\.[1-9][0-9]*)?$`)
	ErrUpdateMissing = errors.New("update job not found")
	ErrUpdateRequest = errors.New("invalid job or event cursor")
	ErrUpdateState   = errors.New("invalid update state")
)

func terminalUpdate(phase string) bool {
	switch phase {
	case "COMPLETED", "FAILED", "REJECTED", "RECOVERY_REQUIRED":
		return true
	}
	return false
}

func updateDirectory(path string) error {
	if !filepath.IsAbs(path) {
		return ErrUpdateState
	}
	st, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return ErrUpdateMissing
	}
	if err != nil || !st.IsDir() {
		return ErrUpdateState
	}
	return nil
}

func updateEntries(dir string) ([]os.DirEntry, error) {
	if err := updateDirectory(dir); err != nil {
		if err == ErrUpdateMissing {
			return nil, nil
		}
		return nil, err
	}
	return listUpdateEntries(dir, 10000)
}
func listUpdateEntries(dir string, limit int) ([]os.DirEntry, error) {
	f, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	rows, err := f.ReadDir(limit + 1)
	if len(rows) > limit {
		return nil, ErrUpdateState
	}
	if errors.Is(err, io.EOF) {
		err = nil
	}
	return rows, err
}

func updateBytes(path string, limit int64) ([]byte, error) {
	if updateDirectory(filepath.Dir(path)) != nil {
		return nil, ErrUpdateMissing
	}
	return readState(path, limit, ErrUpdateMissing, ErrUpdateState)
}

func decodeJob(data []byte, id string) (dto.OperatorUpdateJobDTO, error) {
	var v dto.OperatorUpdateJobDTO
	if json.Unmarshal(data, &v) != nil || v.SchemaVersion != 1 || v.JobID != id || strings.TrimSpace(v.Phase) == "" || v.Percent < 0 || v.Percent > 100 {
		return v, ErrUpdateState
	}
	return v, nil
}

func readUpdateJob(dir, id string) (dto.OperatorUpdateJobDTO, error) {
	data, err := updateBytes(filepath.Join(dir, id, "status.json"), 64<<10)
	if err != nil {
		return dto.OperatorUpdateJobDTO{}, err
	}
	return decodeJob(data, id)
}

func (c UpdateConfig) rollbackPoint() *dto.OperatorRollbackDTO {
	data, err := updateBytes(filepath.Join(c.StateDir, "runtime", "recovery.json"), 4096)
	var point dto.OperatorRollbackDTO
	if err != nil || json.Unmarshal(data, &point) != nil || !updateJobID.MatchString(strings.TrimSpace(point.JobID)) ||
		!releaseVersion.MatchString(strings.TrimSpace(point.TargetVersion)) || !crypto.ValidHash(strings.TrimSpace(point.ArtifactSha256)) || point.FromVersion != strings.TrimSpace(c.SoftwareVersion) {
		return nil
	}
	return &point
}

type updateCandidate struct {
	job                dto.OperatorUpdateJobDTO
	updated, requested time.Time
	worker             bool
}

func (a updateCandidate) newer(b updateCandidate) bool {
	if !a.updated.Equal(b.updated) {
		return a.updated.After(b.updated)
	}
	if !a.requested.Equal(b.requested) {
		return a.requested.After(b.requested)
	}
	if a.worker != b.worker {
		return a.worker
	}
	return a.job.JobID > b.job.JobID
}

func (c UpdateConfig) Overview(demo bool) (dto.OperatorUpdateOverviewDTO, error) {
	return c.overview(demo, os.ReadDir)
}

func (c UpdateConfig) overview(demo bool, readDir func(string) ([]os.DirEntry, error)) (dto.OperatorUpdateOverviewDTO, error) {
	view := dto.OperatorUpdateOverviewDTO{Enabled: !demo && c.Enabled, CurrentVersion: strings.TrimSpace(c.SoftwareVersion)}
	if demo {
		return view, nil
	}
	if err := updateDirectory(c.StateDir); err != nil {
		if err == ErrUpdateMissing {
			return view, nil
		}
		return view, err
	}
	statuses := map[string]updateCandidate{}
	for _, name := range []string{"staging", "jobs"} {
		dir := filepath.Join(c.StateDir, name)
		entries, err := updateEntries(dir)
		if err != nil {
			return view, err
		}
		for _, entry := range entries {
			id := entry.Name()
			if !entry.IsDir() || !updateJobID.MatchString(id) {
				continue
			}
			job, err := readUpdateJob(dir, id)
			if err != nil {
				continue
			}
			updated, e1 := time.Parse(time.RFC3339Nano, strings.TrimSpace(job.UpdatedAt))
			requested, e2 := time.Parse(time.RFC3339Nano, strings.TrimSpace(job.RequestedAt))
			if e1 == nil && e2 == nil {
				statuses[id] = updateCandidate{job, updated, requested, name == "jobs"}
			}
		}
	}
	var latest *updateCandidate
	for _, row := range statuses {
		if latest == nil || row.newer(*latest) {
			latest = &row
		}
	}
	if latest != nil {
		job := latest.job
		if !latest.worker {
			var err error
			job, err = c.stagedStatus(job.JobID, job, nil, readDir)
			if err != nil {
				return view, err
			}
		}
		view.LatestJob = &job
	}
	view.Rollback = c.rollbackPoint()
	return view, nil
}

func (c UpdateConfig) UpdateStatus(id string) (dto.OperatorUpdateJobDTO, error) {
	var empty dto.OperatorUpdateJobDTO
	id = strings.TrimSpace(id)
	if !updateJobID.MatchString(id) {
		return empty, ErrUpdateRequest
	}
	if err := updateDirectory(c.StateDir); err != nil {
		return empty, err
	}
	current, err := readUpdateJob(filepath.Join(c.StateDir, "jobs"), id)
	if err != ErrUpdateMissing {
		return current, err
	}
	prior, err := readUpdateJob(filepath.Join(c.StateDir, "staging"), id)
	return c.stagedStatus(id, prior, err, os.ReadDir)
}

// Resolve a rejection only after selecting the staged job. A worker status
// always takes precedence, and listing the overview scans rejections at most once.
func (c UpdateConfig) stagedStatus(id string, prior dto.OperatorUpdateJobDTO, readErr error, readDir func(string) ([]os.DirEntry, error)) (dto.OperatorUpdateJobDTO, error) {
	if readErr != nil && readErr != ErrUpdateMissing {
		return dto.OperatorUpdateJobDTO{}, readErr
	}
	dir := filepath.Join(c.StateDir, "requests", "rejected")
	if updateDirectory(dir) != nil {
		return prior, readErr
	}
	entries, err := readDir(dir)
	if err != nil {
		return dto.OperatorUpdateJobDTO{}, err
	}
	for _, f := range entries {
		if strings.HasSuffix(f.Name(), "-"+id+".json") {
			prior.SchemaVersion, prior.JobID, prior.Phase, prior.Percent = 1, id, "REJECTED", 100
			prior.Message = "The local update helper rejected the staged request."
			prior.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
			prior.BackupPath, prior.MonitorToken = nil, nil
			return prior, nil
		}
	}
	return prior, readErr
}

func (c UpdateConfig) UpdateEvents(id string, after int64, limit int) (dto.OperatorUpdateEventPageDTO, error) {
	page := dto.OperatorUpdateEventPageDTO{Items: []dto.OperatorUpdateEventDTO{}}
	id = strings.TrimSpace(id)
	if !updateJobID.MatchString(id) || after < 0 || limit < 1 || limit > 100 {
		return page, ErrUpdateRequest
	}
	if err := updateDirectory(c.StateDir); err != nil {
		return page, err
	}
	var count int64
	var last dto.OperatorUpdateJobDTO
	add := func(job dto.OperatorUpdateJobDTO) {
		last = job
		count++
		if count > after && len(page.Items) < limit {
			page.Items = append(page.Items, dto.OperatorUpdateEventDTO{Sequence: count, Status: &job})
			page.NextAfter = count
		}
	}
	for _, name := range []string{"staging", "jobs"} {
		data, err := updateBytes(filepath.Join(c.StateDir, name, id, "events.ndjson"), 16<<20)
		if err == ErrUpdateMissing {
			continue
		}
		if err != nil {
			return page, err
		}
		n := 0
		for line := range bytes.Lines(data) {
			if n >= 10000 {
				return page, ErrUpdateState
			}
			n++
			if len(bytes.TrimSpace(line)) == 0 {
				continue
			}
			v, err := decodeJob(line, id)
			if err != nil {
				break
			}
			add(v)
		}

	}
	current, err := c.UpdateStatus(id)
	if err != nil {
		return page, err
	}
	if count == 0 || current.Phase != last.Phase || current.Percent != last.Percent || current.UpdatedAt != last.UpdatedAt {
		add(current)
	}
	if len(page.Items) == 0 {
		page.NextAfter = min(after, count)
	}
	page.Terminal = terminalUpdate(current.Phase)
	return page, nil
}
