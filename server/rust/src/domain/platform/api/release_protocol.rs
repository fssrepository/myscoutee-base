#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct UpdateManifest {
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_size_bytes: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub artifact_sha256: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub package_signing_key_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub package_signature: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub release_notes_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_downtime_seconds: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub supersedes_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub superseded_by_version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub revocation_reason: String,
}
