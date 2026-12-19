use crate::common::{
    bootstrap::Error,
    transport::{Client, Mode, bounded, service_valid},
};
use axum::http::{HeaderMap, Method, Uri};
pub const CLIENT: &str = "X-MyScoutee-Authorization-Client";
pub const TOKEN: &str = "X-MyScoutee-Authorization-Token";
pub const NONCE: &str = "X-MyScoutee-Authorization-Nonce";
pub const METHOD: &str = "X-MyScoutee-Authorization-Method";
pub const PEER: &str = "X-MyScoutee-Authorization-Peer";
pub fn audience(client: &str) -> String {
    format!("assembly:public:{client}")
}
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Authorization {
    pub mode: Mode,
    pub actor: Option<String>,
    pub media_user_id: Option<String>,
}
pub async fn authorize(
    client: &Client,
    service: &str,
    nonce: &str,
    method: &Method,
    uri: &Uri,
    peer: &str,
    source: &HeaderMap,
) -> Result<Authorization, Error> {
    let path = uri.path_and_query().ok_or("missing target")?.as_str();
    if !service_valid(service)
        || !bounded(path, 4096)
        || !path.starts_with('/')
        || path.starts_with("//")
        || path
            .bytes()
            .any(|b| b < 32 || b == 127 || b == b'#' || b == b'\\')
    {
        return Err("invalid authorization target".into());
    }
    let mut headers = HeaderMap::new();
    let mut size = 0;
    for name in [
        "authorization",
        "x-authorization-firebase",
        "x-authorization-link",
        "x-demo-user-id",
        "x-app-session-kind",
        "x-app-session-id",
        "cookie",
        "user-agent",
        "origin",
        "x-forwarded-for",
        "x-forwarded-proto",
        "x-forwarded-host",
    ] {
        for v in source.get_all(name) {
            size += name.len() + v.len();
            if size > 32768 {
                return Err("authorization headers exceed limit".into());
            }
            headers.append(name, v.clone());
        }
    }
    for (key, value) in [
        (CLIENT, service),
        (NONCE, nonce),
        (METHOD, method.as_str()),
        (PEER, peer),
    ] {
        headers.insert(key, value.parse()?);
    }
    let result: Authorization = client.authorize(path, headers).await?;
    if result
        .actor
        .as_ref()
        .is_some_and(|s| result.media_user_id.is_some() || !bounded(s, 8192))
        || result
            .media_user_id
            .as_ref()
            .is_some_and(|s| s.trim().is_empty() || !bounded(s, 512))
    {
        return Err("invalid authorization result".into());
    }
    Ok(result)
}
