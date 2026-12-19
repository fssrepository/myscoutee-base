use super::media_storage::{is_image, mime_type};
use crate::common::bootstrap::Error;
use crate::domain::media::{ObjectStore, Storage, StoredImageSet, Upload, storage_segment};
use std::{net::IpAddr, time::Duration};
use url::Url;
const LIMIT: usize = 5 * 1024 * 1024;
const ACCEPT: &str = "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.1";
fn blocked(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    if ip.is_loopback() || ip.is_multicast() || ip.is_unspecified() {
        return true;
    }
    match ip {
        IpAddr::V4(v) => v.is_private() || v.is_link_local() || v.octets()[0] == 0,
        IpAddr::V6(v) => {
            v.is_unique_local() || v.is_unicast_link_local() || v.segments()[0] & 0xffc0 == 0xfec0
        }
    }
}
impl<S: ObjectStore> Storage<'_, S> {
    pub async fn import_image_set(
        &self,
        owner: &str,
        entity: &str,
        raw: &str,
    ) -> Result<Option<StoredImageSet>, Error> {
        let Ok(mut url) = Url::parse(raw.trim()) else {
            return Ok(None);
        };
        for _ in 0..=3 {
            if !matches!(url.scheme(), "http" | "https")
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Ok(None);
            }
            let mut client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(8));
            match url.host() {
                Some(url::Host::Domain(host)) => {
                    if host == "localhost" || host.ends_with(".localhost") {
                        return Ok(None);
                    }
                    let addrs: Vec<_> = tokio::time::timeout(
                        Duration::from_secs(5),
                        tokio::net::lookup_host((host, url.port_or_known_default().unwrap())),
                    )
                    .await??
                    .collect();
                    if addrs.is_empty() || addrs.iter().any(|a| blocked(a.ip())) {
                        return Ok(None);
                    }
                    client = client.resolve_to_addrs(host, &addrs);
                }
                Some(url::Host::Ipv4(v)) if !blocked(v.into()) => {}
                Some(url::Host::Ipv6(v)) if !blocked(v.into()) => {}
                _ => return Ok(None),
            }
            let mut response = client
                .build()?
                .get(url.clone())
                .header("Accept", ACCEPT)
                .send()
                .await
                .map_err(|e| e.without_url())?;
            if response.status().is_redirection() {
                let Some(next) = response
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| url.join(v).ok())
                else {
                    return Ok(None);
                };
                url = next;
                continue;
            }
            if !response.status().is_success()
                || response.content_length().is_some_and(|v| v > LIMIT as u64)
            {
                return Ok(None);
            }
            let mut mime = mime_type(
                response
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default(),
            );
            let name = storage_segment(url.path().rsplit('/').next().unwrap_or_default());
            if !is_image(&mime) {
                mime = match name.to_lowercase().rsplit_once('.').map(|(_, x)| x) {
                    Some("jpg" | "jpeg") => "image/jpeg",
                    Some("png") => "image/png",
                    Some("gif") => "image/gif",
                    Some("webp") => "image/webp",
                    _ => return Ok(None),
                }
                .into()
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                if chunk.len() > LIMIT - bytes.len() {
                    return Ok(None);
                }
                bytes.extend_from_slice(&chunk)
            }
            return self
                .store_image_set(
                    owner,
                    entity,
                    Upload {
                        name: &name,
                        content_type: &mime,
                        data: &bytes,
                    },
                    false,
                )
                .await;
        }
        Ok(None)
    }
}
