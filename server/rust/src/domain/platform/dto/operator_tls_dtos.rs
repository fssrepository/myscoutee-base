#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TlsCertificateMode {
    #[default]
    Automatic,
    Manual,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TlsConfigurationDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub capability: String,
    pub unavailable_reason: Option<String>,
    pub enabled: bool,
    pub mode: TlsCertificateMode,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub domain: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub contact_email: String,
    pub auto_renew: bool,
    pub certificate_configured: bool,
    pub certificate_issuer: Option<String>,
    pub certificate_expires_at: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsConfigurationUpdateDto {
    #[serde(default)]
    pub enabled: bool,
    pub mode: TlsCertificateMode,
    #[serde(default, deserialize_with = "crate::common::null_default")]
    pub domain: String,
    #[serde(default, deserialize_with = "crate::common::null_default")]
    pub contact_email: String,
    #[serde(default)]
    pub auto_renew: bool,
    #[serde(
        default,
        skip_serializing,
        deserialize_with = "crate::common::null_default"
    )]
    pub certificate: String,
    #[serde(
        default,
        skip_serializing,
        deserialize_with = "crate::common::null_default"
    )]
    pub private_key: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TlsJobDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub job_id: String,
    pub phase: TlsJobPhase,
    pub percent: i32,
    pub message: Option<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_at: String,
    pub configuration: Option<TlsConfigurationDto>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TlsJobPhase {
    #[default]
    Queued,
    Running,
    Completed,
    Failed,
    Rejected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TlsTestKind {
    #[default]
    Domain,
    Certificate,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsTestRequestDto {
    pub kind: TlsTestKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configuration: Option<TlsConfigurationUpdateDto>,
}
