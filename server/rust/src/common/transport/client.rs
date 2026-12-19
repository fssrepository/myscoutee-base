use crate::common::bootstrap::Error;
use axum::{
    Json,
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use reqwest::{Client as Http, Method};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;
use url::Url;
pub const MODE_HEADER: &str = "X-MyScoutee-Session-Mode";
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Mode {
    Real,
    Demo,
}
impl Mode {
    fn text(self) -> &'static str {
        match self {
            Self::Real => "REAL",
            Self::Demo => "DEMO",
        }
    }
}
pub fn token_valid(t: &str) -> bool {
    (43..=128).contains(&t.len())
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
pub fn service_valid(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
#[derive(Clone)]
pub struct Principal {
    pub caller: String,
    pub authority: String,
    pub mode: Mode,
}
pub struct Internal {
    expected: BTreeMap<String, String>,
    authority: String,
}
impl Internal {
    pub fn new(callers: BTreeMap<String, String>, authority: String) -> Result<Self, Error> {
        let mut tokens = HashSet::new();
        if callers.len() > 64
            || callers
                .iter()
                .any(|(name, t)| !service_valid(name) || !token_valid(t) || !tokens.insert(t))
        {
            return Err("invalid internal credentials".into());
        }
        Ok(Self {
            expected: callers
                .into_iter()
                .map(|(n, t)| (n, format!("Bearer {t}")))
                .collect(),
            authority,
        })
    }
    pub async fn verify(State(guard): State<Arc<Self>>, mut req: Request, next: Next) -> Response {
        let h = req.headers();
        let mut caller = None;
        if h.get_all(header::AUTHORIZATION).iter().count() == 1
            && let Some(provided) = h.get(header::AUTHORIZATION)
            && provided.len() <= 135
        {
            for (name, t) in &guard.expected {
                if bool::from(provided.as_bytes().ct_eq(t.as_bytes())) {
                    caller = Some(name.clone())
                }
            }
        }
        let Some(caller) = caller else {
            return (
                StatusCode::UNAUTHORIZED,
                [
                    (header::WWW_AUTHENTICATE, "Bearer realm=\"internal-read\""),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                Json(json!({"code":"UNAUTHORIZED"})),
            )
                .into_response();
        };
        let mode = match (
            h.get_all(MODE_HEADER).iter().count(),
            h.get(MODE_HEADER).map(|v| v.as_bytes()),
        ) {
            (1, Some(b"REAL")) => Mode::Real,
            (1, Some(b"DEMO")) => Mode::Demo,
            _ => {
                return (
                    StatusCode::BAD_REQUEST,
                    [(header::CACHE_CONTROL, "no-store")],
                    Json(json!({"code":"INVALID_SESSION_MODE"})),
                )
                    .into_response();
            }
        };
        req.extensions_mut().insert(Principal {
            caller,
            authority: guard.authority.clone(),
            mode,
        });
        let mut response = next.run(req).await;
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("no-store"),
        );
        response
    }
}
#[derive(Debug)]
pub struct RemoteError {
    pub status: u16,
    pub code: Option<String>,
}
impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "internal read failed (HTTP {})", self.status)
    }
}
impl std::error::Error for RemoteError {}
pub struct Call<'a> {
    pub operation: &'a str,
    pub path: &'a str,
    pub body: Option<Vec<u8>>,
    pub mode: Mode,
    pub headers: HeaderMap,
    pub max_response: usize,
}
pub type Observer = fn(&str, &str, Duration);
pub struct Client {
    origin: Url,
    pub(super) token: String,
    http: Http,
    slots: Semaphore,
    pub observe: Option<Observer>,
}
impl Client {
    pub fn new(
        origin: &str,
        token: String,
        allow_http: bool,
        connect: Duration,
        request: Duration,
    ) -> Result<Self, Error> {
        Self::with_limit(
            origin,
            token,
            allow_http,
            connect,
            request,
            Duration::from_secs(30),
        )
    }
    pub fn with_limit(
        origin: &str,
        token: String,
        allow_http: bool,
        connect: Duration,
        request: Duration,
        limit: Duration,
    ) -> Result<Self, Error> {
        let origin = Url::parse(origin)?;
        if !origin.has_host()
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.query().is_some()
            || origin.fragment().is_some()
            || origin.path() != "/"
            || !(origin.scheme() == "https" || allow_http && origin.scheme() == "http")
            || !token_valid(&token)
            || connect.is_zero()
            || connect > Duration::from_secs(10)
            || request.is_zero()
            || request > limit
            || limit > Duration::from_secs(900)
        {
            return Err("invalid internal transport configuration".into());
        }
        let http = Http::builder()
            .connect_timeout(connect)
            .timeout(request)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()?;
        Ok(Self {
            origin,
            token,
            http,
            slots: Semaphore::new(8),
            observe: None,
        })
    }
    async fn request(
        &self,
        call: Call<'_>,
        accept: &str,
        public: bool,
    ) -> Result<reqwest::Response, Error> {
        if !call.path.starts_with('/')
            || call.path.starts_with("//")
            || call.path.contains(['\\', '#'])
            || call.max_response == 0
        {
            return Err("invalid internal path".into());
        }
        let url = self.origin.join(call.path)?;
        if url.origin() != self.origin.origin() {
            return Err("invalid internal origin".into());
        }
        let method = if public || call.body.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        let mut req = self
            .http
            .request(method, url)
            .headers(call.headers)
            .header(header::ACCEPT, accept);
        if !public {
            req = req
                .bearer_auth(&self.token)
                .header(MODE_HEADER, call.mode.text());
        }
        if let Some(body) = call.body {
            req = req
                .header(header::CONTENT_TYPE, "application/json")
                .body(body)
        }
        Ok(req.send().await.map_err(|e| e.without_url())?)
    }
    pub async fn exchange<T: DeserializeOwned>(&self, call: Call<'_>) -> Result<T, Error> {
        self.json(call, false).await
    }
    pub(super) async fn json<T: DeserializeOwned>(
        &self,
        call: Call<'_>,
        public: bool,
    ) -> Result<T, Error> {
        let op = call.operation;
        let start = Instant::now();
        let result = async {
            let _permit = self.slots.try_acquire().map_err(|_| "BUSY")?;
            let max = call.max_response;
            let mut response = self.request(call, "application/json", public).await?;
            let valid = content_type(&response, "application/json");
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                if chunk.len() > max - bytes.len() {
                    return Err::<T, Error>("response too large".into());
                }
                bytes.extend_from_slice(&chunk)
            }
            if response.status() != 200 {
                let code = serde_json::from_slice::<Value>(&bytes)
                    .ok()
                    .filter(|v| valid && v.as_object().is_some_and(|o| o.len() == 1))
                    .and_then(|v| v["code"].as_str().map(String::from));
                return Err(RemoteError {
                    status: response.status().as_u16(),
                    code,
                }
                .into());
            }
            if !valid {
                return Err("invalid response".into());
            }
            Ok(serde_json::from_slice::<Option<T>>(&bytes)?.ok_or("invalid response")?)
        }
        .await;
        if let Some(observe) = self.observe {
            observe(
                op,
                if result.is_ok() { "success" } else { "failure" },
                start.elapsed(),
            )
        }
        result
    }
    pub async fn lines(
        &self,
        call: Call<'_>,
        max_frame: usize,
        mut consume: impl FnMut(&[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let _permit = self.slots.try_acquire().map_err(|_| "BUSY")?;
        let mut remaining = call.max_response;
        if max_frame == 0 || max_frame > remaining {
            return Err("invalid stream bounds".into());
        }
        let mut response = self.request(call, "application/x-ndjson", false).await?;
        if response.status() != 200 || !content_type(&response, "application/x-ndjson") {
            return Err("stream unavailable".into());
        }
        let mut line = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            remaining = remaining
                .checked_sub(chunk.len())
                .ok_or("stream too large")?;
            for b in chunk {
                if b == b'\n' {
                    if line.is_empty() {
                        return Err("empty frame".into());
                    }
                    consume(&line)?;
                    line.clear()
                } else {
                    if line.len() >= max_frame {
                        return Err("frame too large".into());
                    }
                    line.push(b)
                }
            }
        }
        if !line.is_empty() {
            return Err("truncated stream".into());
        }
        Ok(())
    }
}
fn content_type(response: &reqwest::Response, expected: &str) -> bool {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case(expected))
}
pub fn query_path(path: &str, pairs: &[(&str, Option<&str>)]) -> Result<String, Error> {
    let mut values = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        if let Some(value) = v {
            if value.encode_utf16().count() > 512 {
                return Err("internal read parameter too long".into());
            }
            values.append_pair(k, value);
        }
    }
    let query = values.finish();
    Ok(if query.is_empty() {
        path.into()
    } else {
        format!("{path}?{query}")
    })
}

pub struct Remote<'a> {
    pub client: &'a Client,
    pub mode: Mode,
}
impl Remote<'_> {
    pub async fn read<T: DeserializeOwned>(
        &self,
        path: &str,
        operation: &str,
        max_response: usize,
    ) -> Result<T, Error> {
        self.client
            .exchange(Call {
                path,
                operation,
                mode: self.mode,
                headers: HeaderMap::new(),
                body: None,
                max_response,
            })
            .await
    }
    pub async fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        operation: &str,
        max_request: usize,
        max_response: usize,
        query: &impl serde::Serialize,
    ) -> Result<T, Error> {
        let data = serde_json::to_vec(query)?;
        if data.len() > max_request {
            return Err("request exceeds size limit".into());
        }
        self.client
            .exchange(Call {
                path,
                operation,
                mode: self.mode,
                headers: HeaderMap::new(),
                body: Some(data),
                max_response,
            })
            .await
    }
}
impl Client {
    pub async fn authorize<T: DeserializeOwned>(
        &self,
        path: &str,
        mut headers: HeaderMap,
    ) -> Result<T, Error> {
        headers.insert("X-MyScoutee-Authorization-Token", self.token.parse()?);
        self.json(
            Call {
                path,
                operation: "public-authority.authorize",
                mode: Mode::Real,
                headers,
                body: None,
                max_response: 32768,
            },
            true,
        )
        .await
    }
}
pub fn bounded(s: &str, n: usize) -> bool {
    s.encode_utf16().count() <= n
}
pub fn endpoint<T: serde::Serialize>(
    result: Result<T, Error>,
    unavailable: &'static str,
) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"code":unavailable})),
        )
            .into_response(),
    }
}
