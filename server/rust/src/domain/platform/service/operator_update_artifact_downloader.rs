use crate::common::bootstrap::Error;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
};
use url::Url;
#[derive(Clone)]
pub struct UpdateConfig {
    pub package_name: String,
    pub software_version: String,
    pub enabled: bool,
    pub monitor_enabled: bool,
    pub github_repository: String,
    pub include_prereleases: bool,
    pub tls_ca: Option<PathBuf>,
    pub release_api_origin: String,
    pub release_download_origin: String,
    pub state_dir: PathBuf,
    pub release_public_key_path: PathBuf,
    pub max_artifact_bytes: u64,
    pub staging_safety_reserve_bytes: u64,
    pub connect_timeout: Duration,
    pub download_timeout: Duration,
}
impl Default for UpdateConfig {
    fn default() -> Self {
        Self {
            package_name: "myscoutee".into(),
            software_version: "unknown".into(),
            enabled: false,
            monitor_enabled: false,
            github_repository: "fssrepository/myscoutee".into(),
            include_prereleases: false,
            tls_ca: None,
            release_api_origin: "https://api.github.com".into(),
            release_download_origin: "https://github.com".into(),
            state_dir: "/var/lib/myscoutee/update".into(),
            release_public_key_path: "/etc/myscoutee/update/release-public-key.pem".into(),
            max_artifact_bytes: 4294967296,
            staging_safety_reserve_bytes: 536870912,
            connect_timeout: Duration::from_secs(10),
            download_timeout: Duration::from_secs(1800),
        }
    }
}
pub(super) fn safe(url: &Url) -> bool {
    url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}
impl UpdateConfig {
    pub async fn client(&self) -> Result<reqwest::Client, Error> {
        let mut client = reqwest::Client::builder()
            .connect_timeout(self.connect_timeout)
            .timeout(self.download_timeout)
            .redirect(reqwest::redirect::Policy::none());
        if let Some(path) = &self.tls_ca {
            let file = fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(path)
                .await?;
            if !file.metadata().await?.is_file() {
                return Err("invalid release TLS CA file".into());
            }
            let mut bytes = Vec::new();
            file.take(65537).read_to_end(&mut bytes).await?;
            if bytes.is_empty() || bytes.len() > 65536 {
                return Err("invalid release TLS CA file".into());
            }
            client = client.tls_built_in_root_certs(false);
            let certs = reqwest::Certificate::from_pem_bundle(&bytes)?;
            if certs.is_empty() {
                client = client.add_root_certificate(reqwest::Certificate::from_der(&bytes)?)
            } else {
                for ca in certs {
                    client = client.add_root_certificate(ca)
                }
            }
        }
        Ok(client.build()?)
    }
    pub async fn download(
        &self,
        raw: &str,
        target: &Path,
        expected: u64,
        mut progress: impl FnMut(u64),
    ) -> Result<(), Error> {
        let mut url = Url::parse(raw.trim())?;
        if !safe(&url)
            || !url.path().to_ascii_lowercase().ends_with(".deb")
            || expected == 0
            || expected > self.max_artifact_bytes
        {
            return Err("invalid signed update URL or size".into());
        }
        let client = self.client().await?;
        let mut seen = HashSet::new();
        for _ in 0..=5 {
            if !seen.insert(url.clone()) {
                return Err("update redirect loop".into());
            }
            let mut res = client
                .get(url.clone())
                .header(
                    "Accept",
                    "application/vnd.debian.binary-package, application/octet-stream",
                )
                .send()
                .await
                .map_err(|e| e.without_url())?;
            if matches!(res.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                let loc = res
                    .headers()
                    .get("location")
                    .ok_or("missing redirect")?
                    .to_str()?;
                url = url.join(loc)?;
                if !safe(&url) {
                    return Err("unsafe redirect".into());
                }
                continue;
            }
            if res.status().as_u16() != 200
                || res.content_length().is_some_and(|len| len != expected)
            {
                return Err("unexpected update response".into());
            }
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(target)
                .await?;
            let mut written = 0;
            while let Some(chunk) = res.chunk().await? {
                written += chunk.len() as u64;
                if written > expected {
                    return Err("update exceeds signed size".into());
                }
                file.write_all(&chunk).await?;
                progress(written)
            }
            file.sync_all().await?;
            if written != expected {
                return Err("incomplete update".into());
            }
            return Ok(());
        }
        Err("too many update redirects".into())
    }
}
