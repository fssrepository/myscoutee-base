package dto

type OperatorAnnouncementDTO struct {
	Sequence           int64                                 `json:"sequence" bson:"sequence"`
	AnnouncementID     string                                `json:"announcementId" bson:"announcementId"`
	Kind               string                                `json:"kind" bson:"kind"`
	Severity           string                                `json:"severity" bson:"severity"`
	PublishedAt        string                                `json:"publishedAt" bson:"publishedAt"`
	ExpiresAt          *string                               `json:"expiresAt" bson:"expiresAt"`
	TitleKey           *string                               `json:"titleKey" bson:"titleKey"`
	BodyKey            *string                               `json:"bodyKey" bson:"bodyKey"`
	Localizations      []OperatorAnnouncementLocalizationDTO `json:"localizations" bson:"localizations"`
	Links              []OperatorAnnouncementLinkDTO         `json:"links" bson:"links"`
	UpdateManifest     *OperatorUpdateManifestDTO            `json:"updateManifest,omitempty" bson:"updateManifest,omitempty"`
	UpdateManifestHash string                                `json:"updateManifestHash" bson:"updateManifestHash"`
	AnnouncementHash   string                                `json:"announcementHash" bson:"announcementHash"`
}

type OperatorAnnouncementLinkDTO struct {
	Relation string `json:"relation" bson:"relation"`
	URL      string `json:"url" bson:"url"`
}

type OperatorAnnouncementLocalizationDTO struct {
	Locale string `json:"locale" bson:"locale"`
	Title  string `json:"title" bson:"title"`
	Body   string `json:"body" bson:"body"`
}

type OperatorAnnouncementPageDTO struct {
	Snapshot   *OperatorAnnouncementSnapshotDTO `json:"snapshot,omitempty" bson:"snapshot,omitempty"`
	Items      []OperatorAnnouncementDTO        `json:"items" bson:"items"`
	NextCursor string                           `json:"nextCursor" bson:"nextCursor"`
}

type OperatorAnnouncementSnapshotDTO struct {
	SnapshotID           string `json:"snapshotId" bson:"snapshotId"`
	AsOf                 string `json:"asOf" bson:"asOf"`
	ThroughSequence      int64  `json:"throughSequence" bson:"throughSequence"`
	AnnouncementHeadHash string `json:"announcementHeadHash" bson:"announcementHeadHash"`
	Kind                 string `json:"kind" bson:"kind"`
	Severity             string `json:"severity" bson:"severity"`
	Channel              string `json:"channel" bson:"channel"`
	IncludeExpired       bool   `json:"includeExpired" bson:"includeExpired"`
	CreatedAt            string `json:"createdAt" bson:"createdAt"`
	SnapshotHash         string `json:"snapshotHash" bson:"snapshotHash"`
}

type OperatorRollbackDTO struct {
	JobID          string `json:"jobId" bson:"jobId"`
	FromVersion    string `json:"fromVersion" bson:"fromVersion"`
	TargetVersion  string `json:"targetVersion" bson:"targetVersion"`
	ArtifactSha256 string `json:"artifactSha256" bson:"artifactSha256"`
}

type OperatorUpdateApprovalDTO struct {
	AnnouncementID string `json:"announcementId" bson:"announcementId"`
}

type OperatorUpdateEventDTO struct {
	Sequence int64                 `json:"sequence" bson:"sequence"`
	Status   *OperatorUpdateJobDTO `json:"status,omitempty" bson:"status,omitempty"`
}

type OperatorUpdateEventPageDTO struct {
	Items     []OperatorUpdateEventDTO `json:"items" bson:"items"`
	NextAfter int64                    `json:"nextAfter" bson:"nextAfter"`
	Terminal  bool                     `json:"terminal" bson:"terminal"`
}

type OperatorUpdateJobDTO struct {
	SchemaVersion  int32   `json:"schemaVersion" bson:"schemaVersion"`
	JobID          string  `json:"jobId" bson:"jobId"`
	Phase          string  `json:"phase" bson:"phase"`
	Percent        int32   `json:"percent" bson:"percent"`
	Message        string  `json:"message" bson:"message"`
	UpdatedAt      string  `json:"updatedAt" bson:"updatedAt"`
	RequestedAt    string  `json:"requestedAt" bson:"requestedAt"`
	RequestedBy    string  `json:"requestedBy" bson:"requestedBy"`
	ManifestHash   string  `json:"manifestHash" bson:"manifestHash"`
	CurrentVersion string  `json:"currentVersion" bson:"currentVersion"`
	TargetVersion  string  `json:"targetVersion" bson:"targetVersion"`
	Channel        string  `json:"channel" bson:"channel"`
	ArtifactSha256 string  `json:"artifactSha256" bson:"artifactSha256"`
	BackupPath     *string `json:"backupPath" bson:"backupPath"`
	MonitorToken   *string `json:"monitorToken" bson:"monitorToken"`
}

type OperatorUpdateManifestDTO struct {
	ManifestVersion             string `json:"manifestVersion" bson:"manifestVersion"`
	ReleaseVersion              string `json:"releaseVersion" bson:"releaseVersion"`
	Channel                     string `json:"channel" bson:"channel"`
	PublishedAt                 string `json:"publishedAt" bson:"publishedAt"`
	MinimumCompatibleVersion    string `json:"minimumCompatibleVersion" bson:"minimumCompatibleVersion"`
	MaximumCompatibleVersion    string `json:"maximumCompatibleVersion" bson:"maximumCompatibleVersion"`
	ArtifactURL                 string `json:"artifactUrl" bson:"artifactUrl"`
	ArtifactSizeBytes           int64  `json:"artifactSizeBytes" bson:"artifactSizeBytes"`
	ArtifactSha256              string `json:"artifactSha256" bson:"artifactSha256"`
	PackageSigningKeyID         string `json:"packageSigningKeyId" bson:"packageSigningKeyId"`
	PackageSignature            string `json:"packageSignature" bson:"packageSignature"`
	ReleaseNotesURL             string `json:"releaseNotesUrl" bson:"releaseNotesUrl"`
	BackupRequired              bool   `json:"backupRequired" bson:"backupRequired"`
	ExpectedDowntimeSeconds     int64  `json:"expectedDowntimeSeconds" bson:"expectedDowntimeSeconds"`
	Status                      string `json:"status" bson:"status"`
	SupersedesVersion           string `json:"supersedesVersion" bson:"supersedesVersion"`
	SupersededByVersion         string `json:"supersededByVersion" bson:"supersededByVersion"`
	RevocationReason            string `json:"revocationReason" bson:"revocationReason"`
	PackageSigningKeyConfigured bool   `json:"packageSigningKeyConfigured" bson:"packageSigningKeyConfigured"`
	PackageSigningKeyMatches    bool   `json:"packageSigningKeyMatches" bson:"packageSigningKeyMatches"`
	PackageSignatureVerified    bool   `json:"packageSignatureVerified" bson:"packageSignatureVerified"`
}

type OperatorUpdateOverviewDTO struct {
	Enabled        bool                  `json:"enabled" bson:"enabled"`
	CurrentVersion string                `json:"currentVersion" bson:"currentVersion"`
	LatestJob      *OperatorUpdateJobDTO `json:"latestJob" bson:"latestJob,omitempty"`
	Rollback       *OperatorRollbackDTO  `json:"rollback" bson:"rollback,omitempty"`
}
