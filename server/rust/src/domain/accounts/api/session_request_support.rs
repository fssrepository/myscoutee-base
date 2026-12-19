use axum::http::{HeaderMap, Uri, header};
pub const SESSION_HEADER: &str = "X-App-Session-Id";
pub const MEDIA_COOKIE: &str = "myscoutee_media_session";
pub fn is_login_request(path: &str) -> bool {
    matches!(path, "/auth/session/login" | "/api/auth/session/login")
}
pub fn query(uri: &Uri, key: &str) -> Option<String> {
    url::form_urlencoded::parse(uri.query()?.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}
pub fn is_socket(path: &str) -> bool {
    path.ends_with("/activities/chats/ws") || path.ends_with("/admin/notifications/ws")
}
pub fn bearer_token(uri: &Uri, h: &HeaderMap) -> Option<String> {
    if let Some(s) = h.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok())
        && s.get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case("Bearer "))
    {
        return Some(s[7..].trim().into());
    }
    if is_socket(uri.path()) {
        return query(uri, "token");
    }
    None
}
