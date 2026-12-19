#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorAnnouncementDto {
    pub sequence: i64,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub announcement_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub kind: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub severity: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub published_at: String,
    pub expires_at: Option<String>,
    pub title_key: Option<String>,
    pub body_key: Option<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub localizations: Vec<OperatorAnnouncementLocalizationDto>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub links: Vec<OperatorAnnouncementLinkDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_manifest: Option<OperatorUpdateManifestDto>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub update_manifest_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub announcement_hash: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorAnnouncementLinkDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub relation: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub url: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorAnnouncementLocalizationDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub locale: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub body: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorAnnouncementPageDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<OperatorAnnouncementSnapshotDto>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub items: Vec<OperatorAnnouncementDto>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub next_cursor: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorAnnouncementSnapshotDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub snapshot_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub as_of: String,
    pub through_sequence: i64,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub announcement_head_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub kind: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub severity: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub channel: String,
    pub include_expired: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_at: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub snapshot_hash: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorRollbackDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub job_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub from_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub target_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub artifact_sha256: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorUpdateApprovalDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub announcement_id: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorUpdateEventDto {
    pub sequence: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<OperatorUpdateJobDto>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorUpdateEventPageDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub items: Vec<OperatorUpdateEventDto>,
    pub next_after: i64,
    pub terminal: bool,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorUpdateJobDto {
    pub schema_version: i32,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub job_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub phase: String,
    pub percent: i32,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub message: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_at: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub requested_at: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub requested_by: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub manifest_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub current_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub target_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub channel: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub artifact_sha256: String,
    pub backup_path: Option<String>,
    pub monitor_token: Option<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorUpdateManifestDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub manifest_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub release_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub channel: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub published_at: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub minimum_compatible_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub maximum_compatible_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub artifact_url: String,
    pub artifact_size_bytes: i64,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub artifact_sha256: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub package_signing_key_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub package_signature: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub release_notes_url: String,
    pub backup_required: bool,
    pub expected_downtime_seconds: i64,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub supersedes_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub superseded_by_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub revocation_reason: String,
    pub package_signing_key_configured: bool,
    pub package_signing_key_matches: bool,
    pub package_signature_verified: bool,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorUpdateOverviewDto {
    pub enabled: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub current_version: String,
    pub latest_job: Option<OperatorUpdateJobDto>,
    pub rollback: Option<OperatorRollbackDto>,
}
