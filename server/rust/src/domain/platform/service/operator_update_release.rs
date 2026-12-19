use super::operator_update_artifact_downloader::{UpdateConfig, safe};
use crate::{
    common::{
        bootstrap::Error,
        iso,
        signatures::{PublicKey, sha256, standard_base64, utc_timestamp, valid_hash},
    },
    domain::platform::{
        MANIFEST_VERSION, OperatorAnnouncementDto, OperatorUpdateManifestDto, UpdateManifest,
        parse_version, signing_key_id,
    },
};
use axum::http::StatusCode;
use regex::Regex;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, sync::LazyLock, time::Duration};
use time::OffsetDateTime;
use tokio::{fs, io::AsyncReadExt};

const ASSET: &str = "myscoutee-update-rust.json";
static PACKAGE_ARCH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,31}\.deb$").unwrap());
const INVALID: StatusCode = StatusCode::BAD_GATEWAY;
static CHANNEL: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[a-z][a-z0-9._-]{0,31}$").unwrap());
static REPO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$").unwrap());

#[test]
fn selects_installed_variant_for_discovery_and_rollback() {
    let releases = || {
        [
            ("1.6.2", "myscoutee_1.6.2-go_amd64.deb"),
            ("1.6.1", "myscoutee_1.6.1-rust_all.deb"),
            ("1.6.0", "myscoutee-template_1.6.0-rust_amd64.deb"),
            ("1.5.2", "myscoutee_1.5.2_amd64.deb"),
        ]
        .into_iter()
        .map(|(tag, name)| Release {
            tag_name: format!("v{tag}"),
            assets: vec![Asset {
                name: name.into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .collect()
    };
    let config = UpdateConfig::default();
    assert_eq!(
        config
            .select_release(releases(), None)
            .unwrap()
            .unwrap()
            .version(),
        "1.6.1"
    );
    for tag in ["1.6.2", "1.6.0", "1.5.2"] {
        assert!(
            config
                .select_release(releases(), Some(tag))
                .unwrap()
                .is_none()
        );
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleasePage {
    pub checked_at: String,
    pub items: Vec<OperatorAnnouncementDto>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Asset {
    name: String,
    browser_download_url: String,
    size: i64,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}
impl Release {
    fn version(&self) -> &str {
        self.tag_name.strip_prefix('v').unwrap_or(&self.tag_name)
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Envelope {
    schema_version: i32,
    #[serde(rename = "manifestBase64")]
    manifest: String,
    signature: String,
}

fn origin(value: &str) -> Result<Url, StatusCode> {
    let u = Url::parse(value).map_err(|_| INVALID)?;
    if !safe(&u)
        || u.port() == Some(0)
        || u.query().is_some()
        || u.path() != "/"
        || !value.starts_with("https://")
        || value
            .strip_prefix("https://")
            .unwrap_or_default()
            .trim_end_matches('/')
            .contains('/')
        || value.ends_with("//")
    {
        return Err(INVALID);
    }
    Ok(u)
}

async fn read_catalog(
    client: &Client,
    api: &Url,
    download: &Url,
    mut url: Url,
    limit: usize,
) -> Result<Vec<u8>, StatusCode> {
    let mut visited = HashSet::new();
    for _ in 0..=5 {
        let github = download.as_str() == "https://github.com/"
            && url.port_or_known_default() == Some(443)
            && matches!(
                url.host_str(),
                Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
            );
        if !safe(&url)
            || (!github && url.origin() != api.origin() && url.origin() != download.origin())
            || !visited.insert(url.clone())
        {
            return Err(INVALID);
        }
        let mut response = client
            .get(url.clone())
            .timeout(Duration::from_secs(30))
            .header(
                "Accept",
                "application/octet-stream, application/vnd.github+json",
            )
            .header("User-Agent", "MyScoutee")
            .send()
            .await
            .map_err(|_| INVALID)?;
        match response.status().as_u16() {
            301 | 302 | 303 | 307 | 308 => {
                let location = response
                    .headers()
                    .get("Location")
                    .ok_or(INVALID)?
                    .to_str()
                    .map_err(|_| INVALID)?;
                url = url.join(location).map_err(|_| INVALID)?;
            }
            200 => {
                let mut data = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|_| INVALID)? {
                    if data.len() + chunk.len() > limit {
                        return Err(INVALID);
                    }
                    data.extend_from_slice(&chunk);
                }
                return Ok(data);
            }
            _ => return Err(INVALID),
        }
    }
    Err(INVALID)
}

impl UpdateConfig {
    async fn release_key(&self) -> Result<PublicKey, StatusCode> {
        let missing = StatusCode::PRECONDITION_REQUIRED;
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.release_public_key_path)
            .await
            .map_err(|_| missing)?;
        if !file.metadata().await.map_err(|_| missing)?.is_file() {
            return Err(missing);
        }
        let mut data = Vec::new();
        file.take(4097)
            .read_to_end(&mut data)
            .await
            .map_err(|_| missing)?;
        if data.len() > 4096 {
            return Err(missing);
        }
        PublicKey::parse(&data).map_err(|_| INVALID)
    }

    fn verify_manifest(
        &self,
        key: &PublicKey,
        env: Envelope,
    ) -> Result<OperatorAnnouncementDto, Error> {
        let raw = standard_base64(&env.manifest)?;
        let mut message = b"myscoutee-update-catalog-v1\n".to_vec();
        message.extend_from_slice(&raw);
        if env.schema_version != 1 || !key.verify_base64(&message, &env.signature)? {
            return Err("invalid signed update".into());
        }
        let m: UpdateManifest = serde_json::from_slice(&raw)?;
        let size = m.artifact_size_bytes.ok_or("size required")?;
        let downtime = m.expected_downtime_seconds.ok_or("downtime required")?;
        let url = Url::parse(&m.artifact_url)?;
        parse_version(&m.release_version)?;
        utc_timestamp(&m.published_at)?;
        if m.manifest_version != MANIFEST_VERSION
            || m.status != "AVAILABLE"
            || m.backup_required != Some(false)
            || downtime < 0
            || size < 1
            || size as u64 > self.max_artifact_bytes
            || !CHANNEL.is_match(&m.channel)
            || parse_version(&m.minimum_compatible_version)?
                > parse_version(&m.maximum_compatible_version)?
            || !valid_hash(&m.artifact_sha256)
            || !safe(&url)
            || !url.path().to_ascii_lowercase().ends_with(".deb")
            || signing_key_id(&key.to_der()) != m.package_signing_key_id
            || !key.verify_base64(&m.release_package()?, &m.package_signature)?
        {
            return Err("invalid update manifest".into());
        }
        let hash = sha256(&m.canonical()?);
        Ok(OperatorAnnouncementDto {
            sequence: 1,
            announcement_id: format!("ann_{}", &hash[7..39]),
            kind: "UPDATE".into(),
            severity: "NOTICE".into(),
            published_at: m.published_at.clone(),
            update_manifest_hash: hash.clone(),
            announcement_hash: hash,
            update_manifest: Some(OperatorUpdateManifestDto {
                manifest_version: m.manifest_version,
                release_version: m.release_version,
                channel: m.channel,
                published_at: m.published_at,
                minimum_compatible_version: m.minimum_compatible_version,
                maximum_compatible_version: m.maximum_compatible_version,
                artifact_url: m.artifact_url,
                artifact_size_bytes: size,
                artifact_sha256: m.artifact_sha256,
                package_signing_key_id: m.package_signing_key_id,
                package_signature: m.package_signature,
                release_notes_url: m.release_notes_url,
                backup_required: false,
                expected_downtime_seconds: downtime,
                status: m.status,
                supersedes_version: m.supersedes_version,
                superseded_by_version: m.superseded_by_version,
                revocation_reason: m.revocation_reason,
                package_signing_key_configured: true,
                package_signing_key_matches: true,
                package_signature_verified: true,
            }),
            ..Default::default()
        })
    }

    fn matches_package(&self, version: &str, name: &str) -> bool {
        name.strip_prefix(&format!("{}_{version}-rust_", self.package_name))
            .is_some_and(|arch| PACKAGE_ARCH.is_match(arch))
    }

    fn select_release(
        &self,
        rows: Vec<Release>,
        exact: Option<&str>,
    ) -> Result<Option<Release>, StatusCode> {
        let mut best = None;
        let mut version = None;
        for row in rows {
            if row.draft
                || row.prerelease && !self.include_prereleases
                || exact.is_some_and(|s| s != row.version())
                || !row.assets.iter().any(|a| a.name.ends_with(".deb"))
            {
                continue;
            }
            let v = parse_version(row.version()).map_err(|_| INVALID)?;
            if !row
                .assets
                .iter()
                .any(|a| self.matches_package(row.version(), &a.name))
            {
                continue;
            }
            if version.as_ref().is_none_or(|old| &v > old) {
                best = Some(row);
                version = Some(v);
            }
        }
        Ok(best)
    }

    pub async fn releases(&self, exact: Option<&str>) -> Result<ReleasePage, StatusCode> {
        if let Some(version) = exact {
            parse_version(version).map_err(|_| StatusCode::BAD_REQUEST)?;
        }
        let repo = &self.github_repository;
        if !REPO.is_match(repo) {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let api = origin(&self.release_api_origin)?;
        let download = origin(&self.release_download_origin)?;
        let client = self.client().await.map_err(|_| INVALID)?;
        let url = api
            .join(&format!("repos/{repo}/releases?per_page=100"))
            .map_err(|_| INVALID)?;
        let data = read_catalog(&client, &api, &download, url, 2 << 20).await?;
        let rows = serde_json::from_slice(&data).map_err(|_| INVALID)?;
        let Some(row) = self.select_release(rows, exact)? else {
            if exact.is_some() {
                return Err(StatusCode::CONFLICT);
            }
            return Ok(ReleasePage {
                checked_at: iso(OffsetDateTime::now_utc()),
                items: vec![],
            });
        };
        let mut matches = row.assets.iter().filter(|a| a.name == ASSET);
        let metadata = matches.next().ok_or(StatusCode::PRECONDITION_FAILED)?;
        let prefix = format!("{download}{repo}/releases/download/{}/", row.tag_name);
        let url = Url::parse(&metadata.browser_download_url).map_err(|_| INVALID)?;
        if matches.next().is_some() || metadata.browser_download_url != format!("{prefix}{ASSET}") {
            return Err(INVALID);
        }
        let data = read_catalog(&client, &api, &download, url, 256 << 10).await?;
        let env = serde_json::from_slice(&data).map_err(|_| INVALID)?;
        let key = self.release_key().await?;
        let item = self.verify_manifest(&key, env).map_err(|_| INVALID)?;
        let m = item.update_manifest.as_ref().ok_or(INVALID)?;
        if m.release_version != row.version()
            || !m.artifact_url.starts_with(&prefix)
            || !row.assets.iter().any(|a| {
                a.browser_download_url == m.artifact_url
                    && a.size == m.artifact_size_bytes
                    && a.browser_download_url == format!("{prefix}{}", a.name)
                    && self.matches_package(row.version(), &a.name)
            })
        {
            return Err(INVALID);
        }
        Ok(ReleasePage {
            checked_at: iso(OffsetDateTime::now_utc()),
            items: vec![item],
        })
    }
}
