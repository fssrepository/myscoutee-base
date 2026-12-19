use crate::common::bootstrap::Error;
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const TOKEN: &str = "https://oauth-login.cloud.huawei.com/oauth2/v3/token";
const PUSH: &str = "https://push-api.cloud.huawei.com/v1/";
const FAILED: &str = "Huawei Push Kit request failed";
static HTTP: LazyLock<Result<Client, reqwest::Error>> = LazyLock::new(|| {
    Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
});

pub struct HuaweiPushDelivery {
    id: String,
    secret: String,
    bearer: Mutex<Option<(String, Instant)>>,
}

pub fn configured(demo: bool) -> bool {
    !demo
        && std::env::var("HUAWEI_PUSH_CLIENT_ID")
            .is_ok_and(|s| !s.trim().is_empty() && s.trim().bytes().all(|c| c.is_ascii_digit()))
        && std::env::var("HUAWEI_PUSH_CLIENT_SECRET").is_ok_and(|s| !s.trim().is_empty())
}

async fn post(request: RequestBuilder) -> Result<(u16, Value), Error> {
    let mut response = request.send().await.map_err(|_| FAILED)?;
    let status = response.status().as_u16();
    if status != 200 {
        return Ok((status, Value::Null));
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILED)? {
        if data.len() + chunk.len() > 1048576 {
            return Err(FAILED.into());
        }
        data.extend_from_slice(&chunk)
    }
    Ok((200, serde_json::from_slice(&data).map_err(|_| FAILED)?))
}

// A partial response may contain tokens. Only return verified members of the submitted batch.
fn partial(tokens: &[String], message: &str) -> Result<HashSet<String>, Error> {
    let result: Value = serde_json::from_str(message).map_err(|_| FAILED)?;
    let invalid: HashSet<String> =
        serde_json::from_value(result["illegal_tokens"].clone()).map_err(|_| FAILED)?;
    if invalid.is_empty()
        || !invalid.iter().all(|s| tokens.contains(s))
        || result["failure"].as_u64() != Some(invalid.len() as u64)
        || result["success"].as_u64() != Some((tokens.len() - invalid.len()) as u64)
    {
        return Err(FAILED.into());
    }
    Ok(invalid)
}

impl HuaweiPushDelivery {
    pub fn from_env(demo: bool) -> Option<Self> {
        if !configured(demo) {
            return None;
        }
        Some(Self {
            id: std::env::var("HUAWEI_PUSH_CLIENT_ID").ok()?.trim().into(),
            secret: std::env::var("HUAWEI_PUSH_CLIENT_SECRET")
                .ok()?
                .trim()
                .into(),
            bearer: Mutex::new(None),
        })
    }
    async fn access(&self, http: &Client) -> Result<String, Error> {
        let mut cached = self.bearer.lock().await;
        let now = Instant::now();
        if let Some((token, renew)) = cached.as_ref()
            && *renew > now
        {
            return Ok(token.clone());
        }
        let (status, response) = post(http.post(TOKEN).form(&[
            ("grant_type", "client_credentials"),
            ("client_id", self.id.as_str()),
            ("client_secret", self.secret.as_str()),
        ]))
        .await?;
        let token = response["access_token"].as_str().unwrap_or_default();
        let lifetime = response["expires_in"]
            .as_u64()
            .or_else(|| response["expires_in"].as_str()?.parse().ok())
            .unwrap_or_default();
        if status != 200
            || token.trim().is_empty()
            || token.chars().any(char::is_control)
            || !(1..=2147483647).contains(&lifetime)
        {
            return Err("invalid Huawei OAuth response".into());
        }
        *cached = Some((
            token.to_owned(),
            now + Duration::from_secs(lifetime.saturating_sub(60)),
        ));
        Ok(token.to_owned())
    }
    pub async fn send(
        &self,
        tokens: &[String],
        title: &str,
        body: &str,
    ) -> Result<HashSet<String>, Error> {
        if !(1..=500).contains(&tokens.len()) {
            return Err(FAILED.into());
        }
        let http = HTTP.as_ref().map_err(|_| FAILED)?;
        let access = self.access(http).await?;
        let message = json!({"token":tokens,"android":{"notification":{"title":title,"body":body,"click_action":{"type":3},"foreground_show":false}}});
        let (status, result) = post(
            http.post(format!("{PUSH}{}/messages:send", self.id))
                .bearer_auth(&access)
                .header("content-type", "application/json; charset=UTF-8")
                .json(&json!({"validate_only":false,"message":message})),
        )
        .await?;
        let code = result["code"].as_str().unwrap_or_default();
        if status == 401 || code == "80200001" {
            let mut cached = self.bearer.lock().await;
            if cached.as_ref().is_some_and(|(key, _)| key == &access) {
                *cached = None;
            }
        }
        match code {
            "80000000" => Ok(HashSet::new()),
            "80300007" => Ok(tokens.iter().cloned().collect()),
            "80100000" => partial(tokens, result["msg"].as_str().unwrap_or_default()),
            _ if code.len() == 8 && code.bytes().all(|c| c.is_ascii_digit()) => {
                Err(format!("Huawei Push Kit rejected delivery, code {code}").into())
            }
            _ => Err(FAILED.into()),
        }
    }
}
