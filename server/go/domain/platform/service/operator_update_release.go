package service

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/security/crypto"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

const catalogAsset = "myscoutee-update-go.json"

var packageArch = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}\.deb$`)

func (c UpdateConfig) matchesPackage(tag, name string) bool {
	arch, ok := strings.CutPrefix(name, c.PackageName+"_"+tag+"-go_")
	return ok && packageArch.MatchString(arch)
}

var (
	repositoryName     = regexp.MustCompile("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
	releaseChannel     = regexp.MustCompile("^[a-z][a-z0-9._-]{0,31}$")
	ErrReleaseKey      = errors.New("release public key is not configured")
	ErrReleaseMetadata = errors.New("missing signed update metadata")
	ErrReleaseChanged  = errors.New("selected release is unavailable")
	ErrReleaseSource   = errors.New("release repository is not configured")
	ErrInvalidVersion  = errors.New("invalid release version")
	errUnverified      = errors.New("could not verify published release")
)

type ReleasePage struct {
	CheckedAt string                        `json:"checkedAt"`
	Items     []dto.OperatorAnnouncementDTO `json:"items"`
}

type releaseAsset struct {
	Name string
	URL  string `json:"browser_download_url"`
	Size int64
}
type publishedRelease struct {
	Tag               string `json:"tag_name"`
	Draft, Prerelease bool
	Assets            []releaseAsset
}

func (c UpdateConfig) releaseKey() ([]byte, error) {
	f, err := os.OpenFile(c.ReleasePublicKeyPath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, ErrReleaseKey
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > 4096 {
		return nil, ErrReleaseKey
	}
	data, err := io.ReadAll(io.LimitReader(f, 4097))
	if err != nil || len(data) > 4096 {
		return nil, ErrReleaseKey
	}
	return data, nil
}

func (c UpdateConfig) verifyRelease(data []byte) (*dto.OperatorAnnouncementDTO, error) {
	var envelope map[string]json.RawMessage
	var schema int
	var encoded, signature string
	if len(data) > 256<<10 || json.Unmarshal(data, &envelope) != nil || len(envelope) != 3 ||
		json.Unmarshal(envelope["schemaVersion"], &schema) != nil || schema != 1 ||
		json.Unmarshal(envelope["manifestBase64"], &encoded) != nil || json.Unmarshal(envelope["signature"], &signature) != nil {
		return nil, errUnverified
	}
	raw, err := crypto.StandardBase64(encoded)
	if err != nil {
		return nil, errUnverified
	}
	keyData, err := c.releaseKey()
	if err != nil {
		return nil, err
	}
	key, err := crypto.PublicKey(keyData)
	if err != nil {
		return nil, errUnverified
	}
	if ok, err := crypto.VerifyBase64(key, append([]byte("myscoutee-update-catalog-v1\n"), raw...), signature); err != nil || !ok {
		return nil, errUnverified
	}
	var m api.UpdateManifest
	if json.Unmarshal(raw, &m) != nil || m.ManifestVersion != api.ManifestVersion || m.Status != "AVAILABLE" ||
		m.BackupRequired == nil || *m.BackupRequired || m.ExpectedDowntimeSeconds == nil || *m.ExpectedDowntimeSeconds < 0 ||
		m.ArtifactSizeBytes == nil || *m.ArtifactSizeBytes < 1 || *m.ArtifactSizeBytes > c.MaxArtifactBytes ||
		!releaseChannel.MatchString(m.Channel) || !crypto.ValidHash(m.ArtifactSha256) {
		return nil, errUnverified
	}
	if _, err := api.ParseVersion(m.ReleaseVersion); err != nil {
		return nil, errUnverified
	}
	minVersion, e1 := api.ParseVersion(m.MinimumCompatibleVersion)
	maxVersion, e2 := api.ParseVersion(m.MaximumCompatibleVersion)
	if e1 != nil || e2 != nil || minVersion.Compare(maxVersion) > 0 {
		return nil, errUnverified
	}
	if _, err := crypto.UTCTimestamp(m.PublishedAt); err != nil {
		return nil, errUnverified
	}
	u, err := url.Parse(m.ArtifactURL)
	if err != nil || !validHTTPS(u) || strings.Contains(m.ArtifactURL, "#") || !strings.HasSuffix(strings.ToLower(u.Path), ".deb") {
		return nil, errUnverified
	}
	der, err := x509.MarshalPKIXPublicKey(key)
	if err != nil || api.SigningKeyID(der) != m.PackageSigningKeyID {
		return nil, errUnverified
	}
	signed, err := m.ReleasePackage()
	if err != nil {
		return nil, errUnverified
	}
	if ok, err := crypto.VerifyBase64(key, signed, m.PackageSignature); err != nil || !ok {
		return nil, errUnverified
	}
	canonical, err := m.Canonical()
	if err != nil {
		return nil, errUnverified
	}
	hash := crypto.SHA256(canonical)
	return &dto.OperatorAnnouncementDTO{
		Sequence: 1, AnnouncementID: "ann_" + hash[7:39], Kind: "UPDATE", Severity: "NOTICE", PublishedAt: m.PublishedAt,
		Localizations: []dto.OperatorAnnouncementLocalizationDTO{}, Links: []dto.OperatorAnnouncementLinkDTO{},
		AnnouncementHash: hash, UpdateManifestHash: hash,
		UpdateManifest: &dto.OperatorUpdateManifestDTO{
			ManifestVersion: m.ManifestVersion, ReleaseVersion: m.ReleaseVersion, Channel: m.Channel, PublishedAt: m.PublishedAt,
			MinimumCompatibleVersion: m.MinimumCompatibleVersion, MaximumCompatibleVersion: m.MaximumCompatibleVersion,
			ArtifactURL: m.ArtifactURL, ArtifactSizeBytes: *m.ArtifactSizeBytes, ArtifactSha256: m.ArtifactSha256,
			PackageSigningKeyID: m.PackageSigningKeyID, PackageSignature: m.PackageSignature, ReleaseNotesURL: m.ReleaseNotesURL,
			BackupRequired: *m.BackupRequired, ExpectedDowntimeSeconds: *m.ExpectedDowntimeSeconds, Status: m.Status,
			SupersedesVersion: m.SupersedesVersion, SupersededByVersion: m.SupersededByVersion, RevocationReason: m.RevocationReason,
			PackageSigningKeyConfigured: true, PackageSigningKeyMatches: true, PackageSignatureVerified: true,
		},
	}, nil
}

func releaseOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || !validHTTPS(u) || u.Port() == "0" || strings.ContainsAny(raw, "?#") || (u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return "", errUnverified
	}
	return strings.TrimSuffix(raw, "/"), nil
}

func sameOrigin(u *url.URL, origin string) bool {
	return strings.TrimSuffix(u.Host, ":443") == strings.TrimSuffix(strings.TrimPrefix(origin, "https://"), ":443")
}

func (c UpdateConfig) readCatalog(ctx context.Context, client *http.Client, raw string, limit int64) ([]byte, error) {
	apiOrigin, err := releaseOrigin(c.ReleaseAPIOrigin)
	if err != nil {
		return nil, err
	}
	downloads, err := releaseOrigin(c.ReleaseDownloadOrigin)
	if err != nil {
		return nil, err
	}
	u, err := url.Parse(raw)
	if err != nil || strings.Contains(raw, "#") {
		return nil, errUnverified
	}
	visited := map[string]bool{}
	for redirects := 0; redirects <= 5; redirects++ {
		if !validHTTPS(u) || visited[u.String()] {
			return nil, errUnverified
		}
		github := downloads == "https://github.com" && (sameOrigin(u, "https://release-assets.githubusercontent.com") || sameOrigin(u, "https://objects.githubusercontent.com"))
		if !sameOrigin(u, apiOrigin) && !sameOrigin(u, downloads) && !github {
			return nil, errUnverified
		}
		visited[u.String()] = true
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Accept", "application/octet-stream, application/vnd.github+json")
		res, err := client.Do(req)
		if err != nil {
			return nil, errUnverified
		}
		switch res.StatusCode {
		case 301, 302, 303, 307, 308:
			res.Body.Close()
			u, err = res.Location()
			if err != nil {
				return nil, errUnverified
			}
		case http.StatusOK:
			defer res.Body.Close()
			data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
			if err != nil || int64(len(data)) > limit {
				return nil, errUnverified
			}
			return data, nil
		default:
			res.Body.Close()
			return nil, errUnverified
		}
	}
	return nil, errUnverified
}

func (c UpdateConfig) selectRelease(rows []publishedRelease, exact string) (*publishedRelease, error) {
	var best *publishedRelease
	var version api.SemanticVersion
	for i := range rows {
		row := &rows[i]
		tag := strings.TrimPrefix(row.Tag, "v")
		if row.Draft || row.Prerelease && !c.IncludePrereleases || exact != "" && tag != exact {
			continue
		}
		for _, asset := range row.Assets {
			if !strings.HasSuffix(asset.Name, ".deb") {
				continue
			}
			v, err := api.ParseVersion(tag)
			if err != nil {
				return nil, errUnverified
			}
			if !c.matchesPackage(tag, asset.Name) {
				continue
			}
			if best == nil || v.Compare(version) > 0 {
				best, version = row, v
			}
			break
		}
	}
	return best, nil
}

func (c UpdateConfig) Releases(ctx context.Context, exact string) (ReleasePage, error) {
	var page ReleasePage
	if exact != "" {
		if _, err := api.ParseVersion(exact); err != nil {
			return page, ErrInvalidVersion
		}
	}
	if !repositoryName.MatchString(c.GitHubRepository) {
		return page, ErrReleaseSource
	}
	origin, err := releaseOrigin(c.ReleaseAPIOrigin)
	if err != nil {
		return page, err
	}
	downloads, err := releaseOrigin(c.ReleaseDownloadOrigin)
	if err != nil {
		return page, err
	}
	client, err := c.Client()
	if err != nil {
		return page, err
	}
	defer client.CloseIdleConnections()
	client.Timeout = 30 * time.Second
	data, err := c.readCatalog(ctx, client, origin+"/repos/"+c.GitHubRepository+"/releases?per_page=100", 2<<20)
	if err != nil {
		return page, err
	}
	var rows []publishedRelease
	if json.Unmarshal(data, &rows) != nil || rows == nil {
		return page, errUnverified
	}
	row, err := c.selectRelease(rows, exact)
	if err != nil {
		return page, err
	}
	if row == nil {
		if exact != "" {
			return page, ErrReleaseChanged
		}
		return ReleasePage{util.ISO(time.Now()), []dto.OperatorAnnouncementDTO{}}, nil
	}
	var metadata *releaseAsset
	for i := range row.Assets {
		if row.Assets[i].Name == catalogAsset {
			if metadata != nil {
				return page, errUnverified
			}
			metadata = &row.Assets[i]
		}
	}
	if metadata == nil {
		return page, ErrReleaseMetadata
	}
	prefix := downloads + "/" + c.GitHubRepository + "/releases/download/" + row.Tag + "/"
	if metadata.URL != prefix+catalogAsset {
		return page, errUnverified
	}
	signed, err := c.readCatalog(ctx, client, metadata.URL, 256<<10)
	if err != nil {
		return page, err
	}
	item, err := c.verifyRelease(signed)
	if err != nil {
		return page, err
	}
	m := item.UpdateManifest
	if m.ReleaseVersion != strings.TrimPrefix(row.Tag, "v") || !strings.HasPrefix(m.ArtifactURL, prefix) {
		return page, errUnverified
	}
	for _, a := range row.Assets {
		if a.URL == m.ArtifactURL && a.Size == m.ArtifactSizeBytes &&
			a.URL == prefix+a.Name && c.matchesPackage(m.ReleaseVersion, a.Name) {
			return ReleasePage{util.ISO(time.Now()), []dto.OperatorAnnouncementDTO{*item}}, nil
		}
	}
	return page, errUnverified
}
