use crate::common::bootstrap::Error;
use crate::domain::platform::{
    FirebaseBatchSendResult, FirebaseTokenSendResult, PushMessage, PushMulticast, Runtime,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use ring::{rand::SystemRandom, signature};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use url::Url;
use zeroize::Zeroizing;
const TOKEN: &str = "https://oauth2.googleapis.com/token";
pub(super) const FAILED: &str = "Firebase capability request failed";
pub(super) fn field<'a>(v: &'a Value, name: &str) -> &'a str {
    v[name].as_str().unwrap_or("").trim()
}
pub struct Firebase {
    pub project: String,
    email: String,
    key_id: String,
    key: signature::RsaKeyPair,
    client: reqwest::Client,
    token: Mutex<(String, Instant)>,
}
impl Runtime {
    pub async fn startup_client(&self) -> Result<Option<Firebase>, Error> {
        if !self.startup_firebase {
            return Ok(None);
        }
        let raw = Zeroizing::new(tokio::fs::read(&self.firebase_account_path).await?);
        Ok(Some(Firebase::new("", &raw)?))
    }
}
#[derive(Debug)]
struct MessagingError(String);
impl std::fmt::Display for MessagingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Firebase delivery failed")
    }
}
impl std::error::Error for MessagingError {}
impl Firebase {
    pub fn new(project: &str, raw: &[u8]) -> Result<Self, Error> {
        let a: Value = serde_json::from_slice(raw).map_err(|_| FAILED)?;
        let credential_project = field(&a, "project_id");
        let project = if project.trim().is_empty() {
            credential_project
        } else {
            project.trim()
        };
        let email = field(&a, "client_email");
        if field(&a, "type") != "service_account"
            || email.is_empty()
            || matches!(project, "" | "." | "..")
            || project.contains(['/', '\\', '?', '#'])
            || !credential_project.is_empty() && project != credential_project
        {
            return Err(FAILED.into());
        }
        let body = field(&a, "private_key")
            .strip_prefix("-----BEGIN PRIVATE KEY-----")
            .and_then(|v| v.strip_suffix("-----END PRIVATE KEY-----"))
            .ok_or(FAILED)?;
        let key_data = Zeroizing::new(
            STANDARD
                .decode(body.split_ascii_whitespace().collect::<String>())
                .map_err(|_| FAILED)?,
        );
        let key = signature::RsaKeyPair::from_pkcs8(&key_data).map_err(|_| FAILED)?;
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            project: project.into(),
            email: email.into(),
            key_id: field(&a, "private_key_id").into(),
            key,
            client,
            token: Mutex::new((String::new(), Instant::now())),
        })
    }
    async fn access(&self) -> Result<String, Error> {
        let mut token = self.token.lock().await;
        if Instant::now() < token.1 {
            return Ok(token.0.clone());
        }
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        let header = json!({"alg":"RS256","typ":"JWT","kid":self.key_id});
        let payload = json!({"iss":self.email,"scope":"https://www.googleapis.com/auth/cloud-platform","aud":TOKEN,"iat":now,"exp":now+3600});
        let message = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(payload.to_string())
        );
        let mut sig = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &signature::RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                message.as_bytes(),
                &mut sig,
            )
            .map_err(|_| FAILED)?;
        let assertion = format!("{message}.{}", URL_SAFE_NO_PAD.encode(sig));
        let req = self.client.post(TOKEN).form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", &assertion),
        ]);
        let v = Self::exchange(req).await?;
        let access = field(&v, "access_token");
        if access.is_empty() {
            return Err(FAILED.into());
        }
        *token = (
            access.into(),
            Instant::now()
                + Duration::from_secs(
                    v["expires_in"]
                        .as_u64()
                        .unwrap_or(0)
                        .min(3600)
                        .saturating_sub(60),
                ),
        );
        Ok(access.into())
    }
    async fn exchange(req: reqwest::RequestBuilder) -> Result<Value, Error> {
        let mut res = req.send().await.map_err(|_| FAILED)?;
        if !res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.to_lowercase().starts_with("application/json"))
        {
            return Err(FAILED.into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| FAILED)? {
            if chunk.len() > 65536 - bytes.len() {
                return Err(FAILED.into());
            }
            bytes.extend_from_slice(&chunk)
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
        if !res.status().is_success() {
            for v in value["error"]["details"].as_array().into_iter().flatten() {
                let code = field(v, "errorCode");
                if !code.is_empty() {
                    return Err(MessagingError(code.into()).into());
                }
            }
            return Err(FAILED.into());
        }
        if !value.is_object() {
            return Err(FAILED.into());
        }
        Ok(value)
    }
    pub(super) async fn call(
        &self,
        url: Url,
        body: Option<Value>,
        origin: Option<&str>,
    ) -> Result<Value, Error> {
        let req = match body {
            Some(v) => self.client.post(url).json(&v),
            None => self.client.get(url),
        };
        let req = if let Some(origin) = origin {
            req.header("Origin", origin)
                .header("Referer", format!("{origin}/"))
        } else {
            req.bearer_auth(self.access().await?)
        };
        Self::exchange(req).await
    }
    pub(super) fn endpoint(&self, base: &str, parts: &[&str]) -> Url {
        let mut url = Url::parse(base).unwrap();
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .push(&self.project)
            .extend(parts);
        url
    }
    pub(super) async fn send_message(&self, v: Value) -> Result<(), Error> {
        let url = self.endpoint(
            "https://fcm.googleapis.com/v1/projects/",
            &["messages:send"],
        );
        let result = self.call(url, Some(json!({"message":v})), None).await?;
        if !field(&result, "name").starts_with(&format!("projects/{}/messages/", self.project)) {
            return Err(FAILED.into());
        }
        Ok(())
    }
    pub async fn send(&self, m: &PushMessage) -> Result<(), Error> {
        let p = m.web_push.as_ref().ok_or(FAILED)?;
        if m.topic.is_empty() == m.token.is_empty() {
            return Err(FAILED.into());
        }
        if let Some(token) = m.token.strip_prefix("ios:") {
            if token.trim().is_empty() {
                return Err(FAILED.into());
            }
            return self
                .send_message(super::apple_firebase_push_delivery::alert(m, p, token))
                .await;
        }
        if m.token.starts_with("hms:") {
            return Err(FAILED.into());
        }
        let mut v = json!({"data":m.data,"webpush":{"data":m.data,"headers":{"Urgency":p.urgency},"fcm_options":{"link":p.link},"notification":{"title":p.title,"body":p.body,"icon":p.icon,"badge":p.badge,"tag":p.tag,"timestamp":p.timestamp_millis}}});
        if m.token.is_empty() {
            v["topic"] = Value::from(m.topic.strip_prefix("/topics/").unwrap_or(&m.topic))
        } else {
            v["token"] = Value::from(m.token.clone())
        }
        self.send_message(v).await
    }
    pub async fn send_all(
        &self,
        messages: &[PushMessage],
    ) -> Result<(FirebaseBatchSendResult, Option<Error>), Error> {
        if !(1..=500).contains(&messages.len()) {
            return Err(FAILED.into());
        }
        let mut batch = FirebaseBatchSendResult::default();
        for m in messages {
            let value = match self.send(m).await {
                Ok(()) => {
                    batch.success_count += 1;
                    FirebaseTokenSendResult {
                        successful: true,
                        error_code: String::new(),
                    }
                }
                Err(err) => {
                    // A transport failure leaves the remaining destinations unconfirmed.
                    let code = match err.downcast::<MessagingError>() {
                        Ok(code) => code,
                        Err(error) => return Ok((batch, Some(error))),
                    };
                    batch.failure_count += 1;
                    FirebaseTokenSendResult {
                        successful: false,
                        error_code: code.0,
                    }
                }
            };
            batch.responses.push(value);
        }
        Ok((batch, None))
    }
    pub async fn send_multicast(
        &self,
        m: &PushMulticast,
    ) -> Result<(FirebaseBatchSendResult, Option<Error>), Error> {
        let ios = m
            .tokens
            .first()
            .is_some_and(|token| token.starts_with("ios:"));
        if m.tokens
            .iter()
            .any(|token| token.starts_with("ios:") != ios || token.starts_with("hms:"))
        {
            return Err(FAILED.into());
        }
        let entries = m
            .tokens
            .iter()
            .map(|token| PushMessage {
                token: token.clone(),
                data: m.data.clone(),
                web_push: m.web_push.clone(),
                topic: String::new(),
            })
            .collect::<Vec<_>>();
        self.send_all(&entries).await
    }
}
