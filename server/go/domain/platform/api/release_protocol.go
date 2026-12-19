package api

type UpdateManifest struct {
	ManifestVersion          string `json:"manifest_version" bson:"manifestVersion"`
	ReleaseVersion           string `json:"release_version" bson:"releaseVersion"`
	Channel                  string `json:"channel" bson:"channel"`
	PublishedAt              string `json:"published_at" bson:"publishedAt"`
	MinimumCompatibleVersion string `json:"minimum_compatible_version" bson:"minimumCompatibleVersion"`
	MaximumCompatibleVersion string `json:"maximum_compatible_version" bson:"maximumCompatibleVersion"`
	ArtifactURL              string `json:"artifact_url" bson:"artifactUrl"`
	ArtifactSizeBytes        *int64 `json:"artifact_size_bytes,omitempty" bson:"artifactSizeBytes,omitempty"`
	ArtifactSha256           string `json:"artifact_sha256" bson:"artifactSha256"`
	PackageSigningKeyID      string `json:"package_signing_key_id" bson:"packageSigningKeyId"`
	PackageSignature         string `json:"package_signature" bson:"packageSignature"`
	ReleaseNotesURL          string `json:"release_notes_url" bson:"releaseNotesUrl"`
	BackupRequired           *bool  `json:"backup_required,omitempty" bson:"backupRequired,omitempty"`
	ExpectedDowntimeSeconds  *int64 `json:"expected_downtime_seconds,omitempty" bson:"expectedDowntimeSeconds,omitempty"`
	Status                   string `json:"status" bson:"status"`
	SupersedesVersion        string `json:"supersedes_version" bson:"supersedesVersion"`
	SupersededByVersion      string `json:"superseded_by_version" bson:"supersededByVersion"`
	RevocationReason         string `json:"revocation_reason" bson:"revocationReason"`
}
