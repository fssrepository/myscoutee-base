use crate::common::bootstrap::Error;
use crate::domain::media::{
    ObjectStore, StoredImageSet, StoredMediaObject, extract_key, image_group, public_key,
    storage_segment, valid_key,
};
use ring::digest::{Context, SHA256};
use std::time::Duration;
use tokio::{fs, process::Command, time::timeout};

pub const DELETION_JOB: &str = "media-deletion";
pub trait DeletionQueue {
    fn enqueue(
        &self,
        base_group_id: Option<&str>,
        references: &[String],
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn run(
        &self,
        actor: &str,
        started_at: time::OffsetDateTime,
    ) -> impl Future<Output = Result<(), Error>> + Send;
}
pub struct Storage<'a, S> {
    pub store: &'a S,
    pub demo: bool,
    pub operator: bool,
}
pub struct Upload<'a> {
    pub name: &'a str,
    pub content_type: &'a str,
    pub data: &'a [u8],
}
pub(super) const VARIANTS: [(&str, &str, &str); 3] = [
    ("small.webp", "128x128>", "76"),
    ("medium.webp", "640x640>", "82"),
    ("large.webp", "1280x1280>", "86"),
];
pub(super) fn mime_type(raw: &str) -> String {
    raw.split(';').next().unwrap_or("").trim().to_lowercase()
}
pub(super) fn is_image(mime: &str) -> bool {
    matches!(
        mime,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    )
}
fn extension(name: &str, mime: &str) -> String {
    if let Some((_, ext)) = name.trim().rsplit_once('.')
        && !ext.is_empty()
    {
        return format!(".{}", ext.to_lowercase());
    }
    match mime {
        "image/png" => ".png",
        "image/webp" => ".webp",
        "image/gif" => ".gif",
        "image/svg+xml" => ".svg",
        "audio/mpeg" => ".mp3",
        "audio/mp4" | "audio/aac" => ".m4a",
        "audio/ogg" => ".ogg",
        "audio/webm" => ".webm",
        "audio/wav" | "audio/x-wav" => ".wav",
        _ if mime.starts_with("audio/") => ".audio",
        _ => ".jpg",
    }
    .into()
}
fn object_url(key: &str) -> String {
    let prefix = if public_key(key) {
        "/media/public?key="
    } else {
        "/api/media/private?key="
    };
    let value = crate::domain::media::encoded_key(key);
    format!("{prefix}{value}")
}
fn object_id() -> String {
    format!(
        "{}-{}",
        time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1000000,
        uuid::Uuid::new_v4()
    )
}
impl<S: ObjectStore> Storage<'_, S> {
    fn namespace(&self, entity: &str) -> &'static str {
        if self.demo {
            "public/demo"
        } else if self.operator && entity == "deployment-branding-logo" {
            "public/branding"
        } else {
            "private"
        }
    }
    pub async fn store_file(
        &self,
        kind: &str,
        owner: &str,
        entity: &str,
        file: Upload<'_>,
    ) -> Result<Option<String>, Error> {
        let owner = storage_segment(owner);
        let entity = storage_segment(entity);
        let mime = mime_type(file.content_type);
        if file.data.is_empty() || owner.is_empty() {
            return Ok(None);
        }
        let prefix = match kind {
            "documents"
                if file.data.len() <= 10485760
                    && matches!(
                        file.content_type,
                        "application/pdf"
                            | "text/plain"
                            | "text/csv"
                            | "application/msword"
                            | "application/vnd.ms-excel"
                            | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                            | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                            | "application/vnd.oasis.opendocument.text"
                            | "application/vnd.oasis.opendocument.spreadsheet"
                    ) =>
            {
                "private"
            }
            "audio"
                if matches!(
                    mime.as_str(),
                    "audio/mpeg"
                        | "audio/mp4"
                        | "audio/aac"
                        | "audio/ogg"
                        | "audio/webm"
                        | "audio/wav"
                        | "audio/x-wav"
                ) =>
            {
                self.namespace(&entity)
            }
            _ => return Ok(None),
        };
        let entity = if entity.is_empty() { "shared" } else { &entity };
        let key = format!(
            "{prefix}/{kind}/{owner}/{entity}/{}{}",
            object_id(),
            extension(file.name, &mime)
        );
        if !valid_key(&key) {
            return Ok(None);
        }
        self.store.put(&key, &mime, file.data).await?;
        Ok(Some(object_url(&key)))
    }
    pub async fn load(&self, key: &str) -> Result<Option<StoredMediaObject>, Error> {
        if key.trim().is_empty() {
            return Ok(None);
        }
        self.store.get(key.trim()).await
    }
    pub async fn delete(&self, reference: &str) -> Result<(), Error> {
        let Some(key) = extract_key(reference) else {
            return Ok(());
        };
        if let Some(group) = image_group(&key) {
            return self.delete_group(group).await;
        }
        self.store.delete(&key).await
    }
    async fn delete_group(&self, group: &str) -> Result<(), Error> {
        self.store.delete(&format!("{group}/original")).await?;
        for (name, _, _) in VARIANTS {
            self.store.delete(&format!("{group}/{name}")).await?
        }
        Ok(())
    }
    pub async fn store_image_set(
        &self,
        owner: &str,
        entity: &str,
        image: Upload<'_>,
        imported: bool,
    ) -> Result<Option<StoredImageSet>, Error> {
        let owner = storage_segment(owner);
        let entity = storage_segment(entity);
        let mime = mime_type(image.content_type);
        if image.data.is_empty()
            || owner.is_empty()
            || !is_image(&mime)
            || (imported && entity.is_empty())
        {
            return Ok(None);
        }
        let id = if imported {
            let mut digest = Context::new(&SHA256);
            digest.update(mime.as_bytes());
            digest.update(&[0]);
            digest.update(image.data);
            format!("import-{}", hex::encode(digest.finish().as_ref()))
        } else {
            object_id()
        };
        let prefix = self.namespace(&entity);
        let entity = if entity.is_empty() { "shared" } else { &entity };
        let group = format!("{prefix}/images/{owner}/{entity}/{id}");
        if !valid_key(&group) {
            return Ok(None);
        }
        let original = format!("{group}/original");
        self.store.put(&original, &mime, image.data).await?;
        if let Err(e) = self.store_variants(&group, &image, &mime).await {
            if !imported {
                self.delete_group(&group).await?
            }
            return Err(e);
        }
        let large_url = object_url(&format!("{group}/large.webp"));
        Ok(Some(StoredImageSet {
            image_url: large_url.clone(),
            original_url: object_url(&original),
            small_url: object_url(&format!("{group}/small.webp")),
            medium_url: object_url(&format!("{group}/medium.webp")),
            large_url,
        }))
    }
    async fn store_variants(
        &self,
        group: &str,
        image: &Upload<'_>,
        mime: &str,
    ) -> Result<(), Error> {
        let dir = tempfile::Builder::new()
            .prefix("myscoutee-image-")
            .tempdir()?;
        let ext = extension(image.name, mime);
        let ext = if ext.len() <= 9 && ext[1..].bytes().all(|b| b.is_ascii_alphanumeric()) {
            ext.as_str()
        } else {
            ".img"
        };
        let input = dir.path().join(format!("source{ext}"));
        fs::write(&input, image.data).await?;
        for (name, geometry, quality) in VARIANTS {
            let out = dir.path().join(name);
            let mut data = Vec::new();
            for cmd in ["magick", "convert"] {
                let mut process = Command::new(cmd);
                process
                    .arg(&input)
                    .args([
                        "-auto-orient",
                        "-strip",
                        "-resize",
                        geometry,
                        "-quality",
                        quality,
                    ])
                    .arg(&out)
                    .kill_on_drop(true)
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                if let Ok(Ok(status)) = timeout(Duration::from_secs(12), process.status()).await
                    && status.success()
                    && let Ok(bytes) = fs::read(&out).await
                    && !bytes.is_empty()
                {
                    data = bytes;
                    break;
                }
            }
            if data.is_empty() {
                return Err("image conversion failed".into());
            }
            self.store
                .put(&format!("{group}/{name}"), "image/webp", &data)
                .await?;
        }
        Ok(())
    }
}
