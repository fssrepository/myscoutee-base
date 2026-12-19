use crate::domain::platform::UpdateManifest;
use crate::{
    common::bootstrap::Error,
    common::signatures::{canonical, sha256},
};
pub const MANIFEST_VERSION: &str = "1";
fn id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|s| {
        s.len() == 32
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}
pub fn valid_announcement_id(s: &str) -> bool {
    id(s, "ann_")
}
pub fn valid_signing_key_id(s: &str) -> bool {
    id(s, "pkey_")
}
pub fn signing_key_id(der: &[u8]) -> String {
    format!("pkey_{}", &sha256(der)[7..39])
}
impl UpdateManifest {
    pub fn canonical(&self) -> Result<Vec<u8>, Error> {
        canonical(
            true,
            &[
                "myscoutee-registry-update-manifest-v1",
                &self.manifest_version,
                &self.release_version,
                &self.channel,
                &self.published_at,
                &self.minimum_compatible_version,
                &self.maximum_compatible_version,
                &self.artifact_url,
                &self
                    .artifact_size_bytes
                    .ok_or("missing artifact size")?
                    .to_string(),
                &self.artifact_sha256,
                &self.package_signing_key_id,
                &self.package_signature,
                &self.release_notes_url,
                &self.backup_required.unwrap_or_default().to_string(),
                &self
                    .expected_downtime_seconds
                    .ok_or("missing downtime")?
                    .to_string(),
                &self.status,
                &self.supersedes_version,
                &self.superseded_by_version,
                &self.revocation_reason,
            ],
        )
    }
    pub fn release_package(&self) -> Result<Vec<u8>, Error> {
        canonical(
            true,
            &[
                "myscoutee-release-package-v1",
                &self.release_version,
                &self.channel,
                &self
                    .artifact_size_bytes
                    .ok_or("missing artifact size")?
                    .to_string(),
                &self.artifact_sha256,
            ],
        )
    }
}
pub fn parse_version(s: &str) -> Result<semver::Version, Error> {
    if !(5..=128).contains(&s.len()) {
        return Err("invalid semantic version".into());
    }
    let mut v = semver::Version::parse(s)?;
    // Registry comparisons ignore build metadata.
    v.build = semver::BuildMetadata::EMPTY;
    Ok(v)
}
