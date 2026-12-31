package service

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/security/crypto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

func releaseFixture(t *testing.T, artifact string) UpdateConfig {
	t.Helper()
	return releaseCatalogFixture(t, artifact, nil, nil)
}

func releaseCatalogFixture(t *testing.T, artifact string, editManifest func(*api.UpdateManifest), editCatalog func(*publishedRelease)) UpdateConfig {
	t.Helper()
	mux := http.NewServeMux()
	const origin = "https://updates.example.test"
	cfg := DefaultUpdateConfig()
	cfg.transport = testhttp.Transport(func(req *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		res := w.Result()
		res.Request = req
		return res, nil
	})
	cfg.Enabled = true
	cfg.MonitorEnabled = true
	cfg.SoftwareVersion = "1.6.1"
	cfg.StateDir = t.TempDir()
	cfg.StagingSafetyReserveBytes = 0
	cfg.ReleaseAPIOrigin = origin
	cfg.ReleaseDownloadOrigin = origin

	cfg.ReleasePublicKeyPath = filepath.Join(cfg.StateDir, "signer.der")
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfg.ReleasePublicKeyPath, der, 0600); err != nil {
		t.Fatal(err)
	}
	const file = "myscoutee_1.6.2-go_amd64.deb"
	prefix := "/" + cfg.GitHubRepository + "/releases/download/v1.6.2/"
	expected := []byte("test package")
	manifest := api.UpdateManifest{ManifestVersion: api.ManifestVersion, ReleaseVersion: "1.6.2", Channel: "stable",
		PublishedAt: "2026-01-02T03:04:05Z", MinimumCompatibleVersion: "1.5.0", MaximumCompatibleVersion: "1.6.1",
		ArtifactURL: origin + prefix + file, ArtifactSizeBytes: new(int64(len(expected))), ArtifactSha256: crypto.SHA256(expected),
		PackageSigningKeyID: api.SigningKeyID(der), BackupRequired: new(false), ExpectedDowntimeSeconds: new(int64(0)), Status: "AVAILABLE"}
	payload, err := manifest.ReleasePackage()
	if err != nil {
		t.Fatal(err)
	}
	sign := func(data []byte) string { return base64.StdEncoding.EncodeToString(ed25519.Sign(key, data)) }
	manifest.PackageSignature = sign(payload)
	if editManifest != nil {
		editManifest(&manifest)
	}
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	envelope := map[string]any{"schemaVersion": 1, "manifestBase64": base64.StdEncoding.EncodeToString(raw), "signature": sign(append([]byte("myscoutee-update-catalog-v1\n"), raw...))}
	row := publishedRelease{Tag: "v1.6.2", Assets: []releaseAsset{
		{Name: file, URL: manifest.ArtifactURL, Size: int64(len(expected))},
		{Name: catalogAsset, URL: origin + prefix + catalogAsset},
	}}
	if editCatalog != nil {
		editCatalog(&row)
	}
	mux.HandleFunc("/repos/"+cfg.GitHubRepository+"/releases", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("per_page") != "100" {
			t.Error("wrong page size")
		}
		json.NewEncoder(w).Encode([]publishedRelease{row})
	})
	mux.HandleFunc("/"+cfg.GitHubRepository+"/releases/download/"+row.Tag+"/"+catalogAsset, func(w http.ResponseWriter, r *http.Request) { json.NewEncoder(w).Encode(envelope) })
	mux.HandleFunc(prefix+file, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/package", http.StatusTemporaryRedirect)
	})
	mux.HandleFunc("/package", func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush()
		fmt.Fprint(w, artifact)
	})
	return cfg
}

func TestOperatorApprovalPublishesOnlyVerifiedDownloads(t *testing.T) {
	for _, tc := range []struct{ name, data, want string }{
		{"verified", "test package", "AWAITING_HOST"},
		{"short", "test", "FAILED"},
		{"extra", "test package extra", "FAILED"},
		{"different content", "fake package", "FAILED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := releaseFixture(t, tc.data)
			jobs := UpdateJobs{Config: cfg}
			page, err := cfg.Releases(t.Context(), "")
			if err != nil || len(page.Items) != 1 {
				t.Fatalf("catalog: %v %v", page, err)
			}
			item := page.Items[0]
			notified := false
			initial, err := jobs.Approve(t.Context(), t.Context(), " admin ", item.AnnouncementID, "", func(p ReleasePage) error {
				notified = len(p.Items) == 1 && p.Items[0].AnnouncementID == item.AnnouncementID
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			// The worker releases the approval lock after its final status is durable.
			jobs.active.Lock()
			jobs.active.Unlock()
			if !notified || initial.MonitorToken == nil || initial.Phase != "CHECKING" || initial.RequestedBy != "admin" {
				t.Fatal("missing approval metadata")
			}
			id := initial.JobID
			last, err := cfg.UpdateStatus(id)
			if err != nil || last.Phase != tc.want || last.MonitorToken != nil {
				t.Fatalf("durable phase %s, error %v", last.Phase, err)
			}
			stage := filepath.Join(cfg.StateDir, "staging", id)
			for _, name := range []string{"monitor.json", "status.json", "events.ndjson"} {
				data, err := os.ReadFile(filepath.Join(stage, name))
				if err != nil || strings.Contains(string(data), *initial.MonitorToken) {
					t.Fatalf("invalid %s", name)
				}
			}
			if _, err := os.Stat(filepath.Join(stage, ".artifact.part")); !os.IsNotExist(err) {
				t.Error("partial artifact remains")
			}
			request, err := os.ReadFile(filepath.Join(cfg.StateDir, "requests", id+".json"))
			path := filepath.Join(stage, "myscoutee.deb")
			if tc.want == "FAILED" {
				if !os.IsNotExist(err) {
					t.Error("published failed update")
				}
				if _, err := os.Stat(path); !os.IsNotExist(err) {
					t.Error("installed invalid artifact")
				}
				return
			}
			var record map[string]any
			if err != nil || json.Unmarshal(request, &record) != nil || record["job_id"] != id || record["requested_by"] != "admin" || record["artifact_sha256"] != item.UpdateManifest.ArtifactSha256 || record["rollback_job_id"] != nil {
				t.Fatalf("bad host request: %v", err)
			}
			if !verifiedArtifact(path, *item.UpdateManifest) {
				t.Error("wrong published artifact")
			}
			if err := cfg.readyToStage(1); !errors.Is(err, ErrReleaseChanged) {
				t.Fatalf("new update accepted during handoff: %v", err)
			}
			rejected := filepath.Join(cfg.StateDir, "requests", "rejected")
			if err := os.Mkdir(rejected, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(filepath.Join(cfg.StateDir, "requests", id+".json"), filepath.Join(rejected, "reason-"+id+".json")); err != nil {
				t.Fatal(err)
			}
			if job, err := cfg.UpdateStatus(id); err != nil || job.Phase != "REJECTED" || job.Percent != 100 {
				t.Fatal("rejection missing", err)
			}
			overview, err := cfg.Overview(false)
			if err != nil || overview.LatestJob == nil || overview.LatestJob.JobID != id || overview.LatestJob.Phase != "REJECTED" || overview.LatestJob.Percent != 100 || overview.LatestJob.MonitorToken != nil {
				t.Fatal("restart lost the rejection", overview.LatestJob, err)
			}
		})
	}
}

func TestApprovalRechecksCurrentReleaseAndOperator(t *testing.T) {
	cfg := releaseFixture(t, "test package")
	page, err := cfg.Releases(t.Context(), "1.6.2")
	if err != nil || len(page.Items) != 1 {
		t.Fatal(err)
	}
	valid := page.Items[0].AnnouncementID
	jobs := UpdateJobs{Config: cfg}
	for _, tc := range []struct {
		actor, id, rollback string
		want                error
	}{
		{"", valid, "", ErrUpdateRequest}, {"name\nline", valid, "", ErrUpdateRequest},
		{"admin", "invalid", "", ErrUpdateRequest}, {"admin", valid, "invalid", ErrUpdateRequest},
		{"admin", valid, "upd_" + strings.Repeat("a", 32), ErrReleaseChanged},
		{"admin", "ann_" + strings.Repeat("0", 32), "", ErrReleaseChanged},
	} {
		if _, err := jobs.Approve(t.Context(), t.Context(), tc.actor, tc.id, tc.rollback, nil); !errors.Is(err, tc.want) {
			t.Fatalf("%q %v", tc.actor, err)
		}
	}
	if _, err := jobs.Approve(t.Context(), t.Context(), "admin", valid, "", func(ReleasePage) error { return errors.New("unavailable") }); !errors.Is(err, ErrUpdateState) {
		t.Error(err)
	}
	jobs.Config.SoftwareVersion = "1.6.2"
	if _, err := jobs.Approve(t.Context(), t.Context(), "admin", valid, "", nil); !errors.Is(err, ErrReleaseChanged) {
		t.Error(err)
	}
	if err := os.Remove(cfg.ReleasePublicKeyPath); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.Releases(t.Context(), ""); !errors.Is(err, ErrReleaseKey) {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(cfg.StateDir, "requests")); !os.IsNotExist(err) {
		t.Fatal("published unapproved request")
	}
}

func TestStagingLimitsAndDurableRecords(t *testing.T) {
	cfg := UpdateConfig{StateDir: t.TempDir(), StagingSafetyReserveBytes: 1}
	for _, size := range []int64{-1, 0, math.MaxInt64} {
		if err := cfg.readyToStage(size); !errors.Is(err, ErrReleaseChanged) {
			t.Fatalf("size %d: %v", size, err)
		}
	}
	if err := cfg.readyToStage(math.MaxInt64 - 1); !errors.Is(err, ErrUpdateSpace) {
		t.Fatal(err)
	}
	record := filepath.Join(cfg.StateDir, "job.json")
	if err := createRecord(record, "first"); err != nil {
		t.Fatal(err)
	}
	if err := createRecord(record, "second"); !errors.Is(err, os.ErrExist) {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(record); err != nil || string(data) != `"first"` {
		t.Error("record overwritten")
	}
	if matches, err := filepath.Glob(filepath.Join(cfg.StateDir, ".update-*.tmp")); err != nil || len(matches) > 0 {
		t.Error("temporary files remain")
	}
}

func TestOperatorUpdateEnvironment(t *testing.T) {
	for key, value := range map[string]string{"ENABLED": "TRUE", "MONITOR_ENABLED": "true", "INCLUDE_PRERELEASES": "false", "MAX_ARTIFACT_BYTES": "1234", "STAGING_SAFETY_RESERVE_BYTES": "0", "STATE_DIR": t.TempDir(), "DOWNLOAD_TIMEOUT": "3m", "DOWNLOAD_CONNECT_TIMEOUT": "1250"} {
		t.Setenv("OPERATOR_UPDATE_"+key, value)
	}
	cfg, err := UpdateProperties("myscoutee-template")
	if err != nil || !cfg.Enabled || !cfg.MonitorEnabled || cfg.IncludePrereleases || cfg.MaxArtifactBytes != 1234 || cfg.StagingSafetyReserveBytes != 0 || cfg.DownloadTimeout != 3*time.Minute || cfg.ConnectTimeout != 1250*time.Millisecond || cfg.StateDir != os.Getenv("OPERATOR_UPDATE_STATE_DIR") {
		t.Fatalf("invalid config: %v", err)
	}
	for k, v := range map[string]string{"MAX_ARTIFACT_BYTES": "-1", "STAGING_SAFETY_RESERVE_BYTES": "a", "DOWNLOAD_TIMEOUT": "0", "DOWNLOAD_CONNECT_TIMEOUT": "invalid"} {
		t.Run(k, func(t *testing.T) {
			t.Setenv("OPERATOR_UPDATE_"+k, v)
			if _, err := UpdateProperties("myscoutee"); err == nil || !strings.Contains(err.Error(), k) {
				t.Fatalf("invalid setting: %v", err)
			}
		})
	}
}

func TestEmptyUpdateLimitsUseDefaults(t *testing.T) {
	t.Setenv("OPERATOR_UPDATE_STAGING_SAFETY_RESERVE_BYTES", "")
	t.Setenv("OPERATOR_UPDATE_MAX_ARTIFACT_BYTES", "")
	t.Setenv("OPERATOR_UPDATE_DOWNLOAD_CONNECT_TIMEOUT", "")
	t.Setenv("OPERATOR_UPDATE_DOWNLOAD_TIMEOUT", "")
	c, err := UpdateProperties("myscoutee")
	d := DefaultUpdateConfig()
	if err != nil || c.MaxArtifactBytes != d.MaxArtifactBytes || c.StagingSafetyReserveBytes != d.StagingSafetyReserveBytes || c.ConnectTimeout != d.ConnectTimeout || c.DownloadTimeout != d.DownloadTimeout {
		t.Fatal(err)
	}
}
