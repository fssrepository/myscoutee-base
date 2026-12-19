use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::signature;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use x509_parser::{parse_x509_certificate, pem::parse_x509_pem};

const ENDPOINT: &str =
    "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const INVALID: &str = "Invalid Firebase authentication token.";
#[derive(Deserialize)]
pub struct FirebaseCredential {
    #[serde(rename = "sub")]
    pub uid: String,
    #[serde(rename = "iss")]
    pub issuer: String,
    #[serde(rename = "aud")]
    pub audience: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub email_verified: bool,
    #[serde(default)]
    pub name: String,
    exp: i64,
    iat: i64,
    #[serde(default)]
    auth_time: i64,
    #[serde(default)]
    firebase: Value,
}
impl FirebaseCredential {
    fn identity(&self, provider: &str) -> Option<&str> {
        self.firebase["identities"][provider]
            .as_array()?
            .iter()
            .find_map(Value::as_str)
    }
    pub fn google_id(&self) -> Option<&str> {
        self.identity("google.com")
    }
    pub fn facebook_id(&self) -> Option<&str> {
        self.identity("facebook.com")
    }
}
struct Keys {
    values: HashMap<String, Vec<u8>>,
    expires: Instant,
}
pub struct FirebaseVerifier {
    project: String,
    keys: Mutex<Keys>,
}
#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: String,
}
fn decode<T: DeserializeOwned>(s: &str) -> Result<T, &'static str> {
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(s).map_err(|_| INVALID)?).map_err(|_| INVALID)
}
impl FirebaseVerifier {
    pub fn new(project: String) -> Self {
        Self {
            project,
            keys: Mutex::new(Keys {
                values: HashMap::new(),
                expires: Instant::now(),
            }),
        }
    }
    async fn key(&self, id: &str) -> Option<Vec<u8>> {
        let mut keys = self.keys.lock().await;
        if Instant::now() < keys.expires {
            return keys.values.get(id).cloned();
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        let mut response = client.get(ENDPOINT).send().await.ok()?;
        if response.status() != 200 {
            return None;
        }
        let ttl = response
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| {
                s.split(',')
                    .find_map(|p| p.trim().strip_prefix("max-age=")?.parse::<u64>().ok())
            })
            .unwrap_or(0)
            .min(86400);
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > 65536 {
                return None;
            }
            bytes.extend_from_slice(&chunk)
        }
        let entries: HashMap<String, String> = serde_json::from_slice(&bytes).ok()?;
        let mut values = HashMap::new();
        for (kid, entry) in entries {
            let (_, pem) = parse_x509_pem(entry.as_bytes()).ok()?;
            let (_, cert) = parse_x509_certificate(&pem.contents).ok()?;
            values.insert(kid, cert.public_key().subject_public_key.data.to_vec());
        }
        *keys = Keys {
            values,
            expires: Instant::now() + Duration::from_secs(ttl),
        };
        keys.values.get(id).cloned()
    }
    pub async fn verify(&self, token: &str) -> Result<FirebaseCredential, &'static str> {
        let (message, sig) = token.rsplit_once('.').ok_or(INVALID)?;
        let (hdr, claims) = message.split_once('.').ok_or(INVALID)?;
        let meta: Header = decode(hdr)?;
        if self.project.is_empty()
            || meta.alg != "RS256"
            || meta.kid.is_empty()
            || claims.contains('.')
        {
            return Err(INVALID);
        }
        let sig = URL_SAFE_NO_PAD.decode(sig).map_err(|_| INVALID)?;
        let key = self.key(&meta.kid).await.ok_or(INVALID)?;
        signature::UnparsedPublicKey::new(&signature::RSA_PKCS1_2048_8192_SHA256, key)
            .verify(message.as_bytes(), &sig)
            .map_err(|_| INVALID)?;
        let v: FirebaseCredential = decode(claims)?;
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        if v.uid.is_empty()
            || v.uid.len() > 128
            || v.audience != self.project
            || v.issuer != format!("https://securetoken.google.com/{}", self.project)
            || v.exp <= now
            || v.iat <= 0
            || v.iat > now
            || v.auth_time > now
        {
            return Err(INVALID);
        }
        Ok(v)
    }
}
