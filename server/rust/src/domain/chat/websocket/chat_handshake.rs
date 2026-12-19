use axum::http::{HeaderMap, StatusCode, Uri};
use std::collections::BTreeMap;
pub fn handshake(uri: &Uri, headers: &HeaderMap) -> Result<BTreeMap<String, String>, StatusCode> {
    let query = uri.query().unwrap_or_default().replace('+', "%2B");
    let get = |key: &str| {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == key)
            .map(|(_, s)| s.trim().to_owned())
            .unwrap_or_default()
    };
    let mut result = BTreeMap::new();
    let mut session = get("sessionKind");
    if session.is_empty() {
        session = crate::common::bootstrap::header(headers, "x-app-session-kind")
            .trim()
            .into()
    }
    if !session.is_empty() {
        result.insert("sessionKind".into(), session);
    }
    let user = get("userId");
    if !user.is_empty() {
        result.insert("userId".into(), user);
    }
    if !uri.path().ends_with("/admin/notifications/ws") {
        let id = get("chatId");
        if id.is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        result.insert("chatId".into(), id);
    }
    Ok(result)
}
