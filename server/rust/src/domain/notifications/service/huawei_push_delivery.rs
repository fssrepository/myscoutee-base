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
    token_url: String,
    push_url: String,
    id: String,
    secret: String,
    bearer: Mutex<Option<(String, Instant)>>,
}

fn credentials(demo: bool, id: &str, secret: &str) -> Option<(String, String)> {
    let (id, secret) = (id.trim(), secret.trim());
    if demo || id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) || secret.is_empty() {
        return None;
    }
    Some((id.into(), secret.into()))
}

fn environment(demo: bool) -> Option<(String, String)> {
    credentials(
        demo,
        &std::env::var("HUAWEI_PUSH_CLIENT_ID").unwrap_or_default(),
        &std::env::var("HUAWEI_PUSH_CLIENT_SECRET").unwrap_or_default(),
    )
}

pub fn configured(demo: bool) -> bool {
    environment(demo).is_some()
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
        environment(demo).map(Self::new)
    }

    fn new((id, secret): (String, String)) -> Self {
        Self {
            token_url: TOKEN.into(),
            push_url: format!("{PUSH}{id}/messages:send"),
            id,
            secret,
            bearer: Mutex::new(None),
        }
    }

    async fn access(&self, http: &Client) -> Result<String, Error> {
        let mut cached = self.bearer.lock().await;
        let now = Instant::now();
        if let Some((token, renew)) = cached.as_ref()
            && *renew > now
        {
            return Ok(token.clone());
        }
        let (status, response) = post(http.post(&self.token_url).form(&[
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
    async fn invalidate(&self, access: &str) {
        let mut cached = self.bearer.lock().await;
        if cached.as_ref().is_some_and(|(key, _)| key == access) {
            *cached = None;
        }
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
            http.post(&self.push_url)
                .bearer_auth(&access)
                .header("content-type", "application/json; charset=UTF-8")
                .json(&json!({"validate_only":false,"message":message})),
        )
        .await?;
        let code = result["code"].as_str().unwrap_or_default();
        if status == 401 || code == "80200001" {
            self.invalidate(&access).await;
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

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use axum::{Router, body::Bytes, http::{HeaderMap, StatusCode}, routing::post};
    use std::{collections::VecDeque, sync::{Arc, Mutex as QueueLock}};

    #[test]
    fn only_real_deployments_with_valid_credentials_can_send() {
        assert!(!configured(true));
        assert!(HuaweiPushDelivery::from_env(true).is_none());
        for (demo, id, secret) in [(true, "1", "secret"), (false, " ", "s"), (false, "a", "s"), (false, "1", " ")] {
            assert!(credentials(demo, id, secret).is_none());
        }
        let h = HuaweiPushDelivery::new(credentials(false, " 123 ", " secret ").unwrap());
        assert_eq!(h.secret, "secret");
        assert_eq!(h.push_url, format!("{PUSH}123/messages:send"));
        assert_eq!(h.token_url, TOKEN);
    }

    #[test]
    fn partial_response_requires_matching_tokens_and_exact_counts() {
        let tokens = ["good".into(), "bad".into()];
        for message in ["{", "{}", r#"{"illegal_tokens":[]}"#,
            r#"{"illegal_tokens":["other"],"failure":1,"success":1}"#,
            r#"{"illegal_tokens":["bad","bad"],"failure":2,"success":0}"#,
            r#"{"illegal_tokens":["bad"],"failure":1,"success":2}"#] {
            assert!(partial(&tokens, message).is_err());
        }
    }

    pub(in super::super) type Requests = Arc<QueueLock<Vec<(HeaderMap, Bytes)>>>;
    pub(in super::super) async fn fixture(replies: Vec<(u16, String)>) -> (HuaweiPushDelivery, Requests, tokio::task::JoinHandle<()>) {
        let requests = Requests::default();
        let log = requests.clone();
        let replies = Arc::new(QueueLock::new(VecDeque::from(replies)));
        let app = Router::new().route("/", post(move |headers: HeaderMap, body: Bytes| {
            let (status, data) = replies.lock().unwrap().pop_front().unwrap();
            log.lock().unwrap().push((headers, body));
            async move { (StatusCode::from_u16(status).unwrap(), data) }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut h = HuaweiPushDelivery::new(("123".into(), "private&secret".into()));
        h.token_url = url.clone();
        h.push_url = url;
        (h, requests, server)
    }

    fn grant(key: &str) -> (u16, String) {
        (200, json!({"access_token":key,"expires_in":"3600"}).to_string())
    }

    #[tokio::test]
    async fn sends_only_device_notification_and_renews_on_rejection() {
        let (h, requests, server) = fixture(vec![
            grant("old"), (200, json!({"code":"80000000"}).to_string()),
            (200, json!({"code":"80100000","msg":json!({"success":1,"failure":1,"illegal_tokens":["bad"]}).to_string()}).to_string()),
            (401, String::new()), grant("second"), (200, json!({"code":"80200001"}).to_string()),
            grant("new"), (200, json!({"code":"80300007"}).to_string()),
            (200, json!({"code":"abcdefgh"}).to_string()),
        ]).await;
        let tokens = ["good".into(), "bad".into()];
        assert!(h.send(&[], "", "").await.is_err());
        assert!(h.send(&vec![String::new(); 501], "", "").await.is_err());
        assert!(h.send(&tokens, "News", "Hello").await.unwrap().is_empty());
        assert_eq!(h.send(&tokens, "", "").await.unwrap(), HashSet::from(["bad".into()]));
        assert!(h.send(&tokens, "", "").await.is_err());
        assert!(h.send(&tokens, "", "").await.is_err());
        assert_eq!(h.send(&tokens, "", "").await.unwrap(), HashSet::from(tokens.clone()));
        h.invalidate("second").await;
        assert_eq!(h.bearer.lock().await.as_ref().unwrap().0, "new");
        assert!(h.send(&tokens, "", "").await.is_err());
        server.abort();
        let log = requests.lock().unwrap();
        assert_eq!(log.len(), 9);
        assert_eq!(&log[0].1[..], b"grant_type=client_credentials&client_id=123&client_secret=private%26secret");
        assert_eq!(log[1].0["authorization"], "Bearer old");
        assert_eq!(log[7].0["authorization"], "Bearer new");
        assert_eq!(serde_json::from_slice::<Value>(&log[1].1).unwrap(),
            json!({"validate_only":false,"message":{"token":tokens,"android":{"notification":{
                "title":"News","body":"Hello","click_action":{"type":3},"foreground_show":false
            }}}}));
    }

    #[tokio::test]
    async fn failed_grants_never_reach_the_send_endpoint() {
        let (h, requests, server) = fixture(vec![
            (403, "private".into()), (200, "{".into()), (200, "x".repeat(1048577)),
            (200, json!({"expires_in":300}).to_string()),
            (200, json!({"access_token":"private\n","expires_in":300}).to_string()),
            (200, json!({"access_token":"private","expires_in":2147483648_u64}).to_string()),
            (200, json!({"access_token":"private","expires_in":0}).to_string()),
            (200, json!({"access_token":"private","expires_in":60}).to_string()), (500, "private".into()),
            (200, "{}".into()),
        ]).await;
        for _ in 0..9 {
            let error = h.send(&["phone".into()], "", "").await.unwrap_err();
            assert!(!error.to_string().contains("private"));
        }
        server.abort();
        assert_eq!(requests.lock().unwrap().len(), 10);
    }
}
