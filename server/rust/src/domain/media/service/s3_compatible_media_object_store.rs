use crate::common::bootstrap::{Error, env_or};
use crate::domain::media::StoredMediaObject;
use s3::{Bucket, BucketConfiguration, Region, creds::Credentials, serde_types::ObjectIdentifier};
use std::time::Duration;
use tokio::sync::Mutex;

pub struct DeleteFailure {
    pub key: String,
    pub code: String,
}
pub trait ObjectStore: Sync {
    fn put(
        &self,
        key: &str,
        mime: &str,
        data: &[u8],
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn get(
        &self,
        key: &str,
    ) -> impl Future<Output = Result<Option<StoredMediaObject>, Error>> + Send;
    fn delete(&self, key: &str) -> impl Future<Output = Result<(), Error>> + Send;
    fn delete_batch(
        &self,
        keys: &[String],
    ) -> impl Future<Output = Result<Vec<DeleteFailure>, Error>> + Send;
}
pub struct S3Store {
    bucket: Box<Bucket>,
    credentials: Credentials,
    region: Region,
    path_style: bool,
    ensured: Mutex<bool>,
}
impl S3Store {
    pub fn from_env() -> Result<Option<Self>, Error> {
        if env_or("MEDIA_ENABLED", "true").eq_ignore_ascii_case("false") {
            return Ok(None);
        }
        let prod = env_or("SPRING_PROFILES_ACTIVE", "dev") == "prod";
        let region = Region::Custom {
            region: env_or("MEDIA_OBJECT_STORE_REGION", "eu-central-1"),
            endpoint: env_or(
                "MEDIA_OBJECT_STORE_ENDPOINT",
                if prod {
                    "http://minio:9000"
                } else {
                    "http://localhost:9000"
                },
            ),
        };
        let fallback = if prod { "" } else { "minioadmin" };
        let access = env_or(
            "MEDIA_OBJECT_STORE_ACCESS_KEY",
            &env_or("MINIO_ROOT_USER", fallback),
        );
        let secret = env_or(
            "MEDIA_OBJECT_STORE_SECRET_KEY",
            &env_or("MINIO_ROOT_PASSWORD", fallback),
        );
        if access.is_empty() || secret.is_empty() {
            return Ok(None);
        }
        let credentials = Credentials::new(Some(&access), Some(&secret), None, None, None)?;
        let path_style =
            !env_or("MEDIA_OBJECT_STORE_PATH_STYLE", "true").eq_ignore_ascii_case("false");
        let mut bucket = Bucket::new(
            &env_or("MEDIA_BUCKET", "myscoutee-media"),
            region.clone(),
            credentials.clone(),
        )?;
        if path_style {
            bucket = bucket.with_path_style()
        }
        Ok(Some(Self {
            bucket,
            credentials,
            region,
            path_style,
            ensured: Mutex::new(false),
        }))
    }
    async fn ensure(&self, renew: bool) -> Result<(), Error> {
        let mut ensured = self.ensured.lock().await;
        if *ensured && !renew {
            return Ok(());
        }
        *ensured = false;
        let (_, status) = self.bucket.head_object("").await?;
        if status == 404 {
            let name = &self.bucket.name;
            let region = self.region.clone();
            let creds = self.credentials.clone();
            let cfg = BucketConfiguration::default();
            let created = if self.path_style {
                Bucket::create_with_path_style(name, region, creds, cfg).await?
            } else {
                Bucket::create(name, region, creds, cfg).await?
            };
            success(created.response_code)?;
        } else {
            success(status)?
        }
        *ensured = true;
        Ok(())
    }
}
fn success(code: u16) -> Result<(), Error> {
    if (200..300).contains(&code) {
        Ok(())
    } else {
        Err(format!("media store HTTP {code}").into())
    }
}
impl ObjectStore for S3Store {
    async fn put(&self, key: &str, mime: &str, data: &[u8]) -> Result<(), Error> {
        self.ensure(false).await?;
        let mut res = self
            .bucket
            .put_object_with_content_type(key, data, mime)
            .await?;
        if res.status_code() == 404
            && String::from_utf8_lossy(res.as_slice()).contains("<Code>NoSuchBucket</Code>")
        {
            self.ensure(true).await?;
            res = self
                .bucket
                .put_object_with_content_type(key, data, mime)
                .await?;
        }
        success(res.status_code())
    }
    async fn get(&self, key: &str) -> Result<Option<StoredMediaObject>, Error> {
        let res = self.bucket.get_object(key).await?;
        if !(200..300).contains(&res.status_code()) || res.as_slice().is_empty() {
            return Ok(None);
        }
        let content_type = res
            .headers()
            .get("content-type")
            .map(|v| v.trim().to_owned())
            .unwrap_or_default();
        Ok(Some(StoredMediaObject {
            bytes: res.to_vec(),
            content_type,
        }))
    }
    async fn delete(&self, key: &str) -> Result<(), Error> {
        if key.trim().is_empty() {
            return Ok(());
        }
        success(self.bucket.delete_object(key).await?.status_code())
    }
    async fn delete_batch(&self, keys: &[String]) -> Result<Vec<DeleteFailure>, Error> {
        if keys.is_empty() {
            return Ok(vec![]);
        }
        if keys.len() > 1000 {
            return Err("media delete batch exceeds storage limit".into());
        }
        let identifiers = keys.iter().map(ObjectIdentifier::new).collect::<Vec<_>>();
        let response = tokio::time::timeout(
            Duration::from_secs(20),
            self.bucket.delete_objects(identifiers),
        )
        .await??;
        Ok(response
            .errors
            .into_iter()
            .filter(|e| e.code != "NoSuchKey")
            .map(|e| DeleteFailure {
                key: e.key,
                code: e.code,
            })
            .collect())
    }
}
