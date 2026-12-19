package api

import (
	"errors"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/mod/semver"

	"github.com/fssrepository/myscoutee-base/server/go/common/security/crypto"
)

const ManifestVersion = "1"

var announcementPattern = regexp.MustCompile(`^ann_[0-9a-f]{32}$`)
var signingKeyPattern = regexp.MustCompile(`^pkey_[0-9a-f]{32}$`)

func ValidAnnouncementID(s string) bool { return announcementPattern.MatchString(s) }
func ValidSigningKeyID(s string) bool   { return signingKeyPattern.MatchString(s) }
func SigningKeyID(der []byte) string    { return "pkey_" + crypto.SHA256(der)[7:39] }
func (m UpdateManifest) Canonical() ([]byte, error) {
	if m.ArtifactSizeBytes == nil || m.ExpectedDowntimeSeconds == nil {
		return nil, errors.New("missing manifest size or downtime")
	}
	return crypto.Canonical(true, "myscoutee-registry-update-manifest-v1", m.ManifestVersion, m.ReleaseVersion, m.Channel, m.PublishedAt, m.MinimumCompatibleVersion, m.MaximumCompatibleVersion, m.ArtifactURL, strconv.FormatInt(*m.ArtifactSizeBytes, 10), m.ArtifactSha256, m.PackageSigningKeyID, m.PackageSignature, m.ReleaseNotesURL, strconv.FormatBool(m.BackupRequired != nil && *m.BackupRequired), strconv.FormatInt(*m.ExpectedDowntimeSeconds, 10), m.Status, m.SupersedesVersion, m.SupersededByVersion, m.RevocationReason)
}

func (m UpdateManifest) ReleasePackage() ([]byte, error) {
	if m.ArtifactSizeBytes == nil {
		return nil, errors.New("missing artifact size")
	}
	return crypto.Canonical(true, "myscoutee-release-package-v1", m.ReleaseVersion, m.Channel, strconv.FormatInt(*m.ArtifactSizeBytes, 10), m.ArtifactSha256)
}

type SemanticVersion struct{ value string }

func ParseVersion(s string) (SemanticVersion, error) {
	invalid := errors.New("invalid semantic version")
	if len(s) < 5 || len(s) > 128 || !semver.IsValid("v"+s) {
		return SemanticVersion{}, invalid
	}
	core, _, _ := strings.Cut(s, "+")
	core, _, _ = strings.Cut(core, "-")
	fields := strings.Split(core, ".")
	if len(fields) != 3 {
		return SemanticVersion{}, invalid
	}
	for _, part := range fields {
		if _, err := strconv.ParseUint(part, 10, 64); err != nil {
			return SemanticVersion{}, invalid
		}
	}
	return SemanticVersion{s}, nil
}

func (v SemanticVersion) Compare(w SemanticVersion) int {
	return semver.Compare("v"+v.value, "v"+w.value)
}
