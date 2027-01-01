use axum::http::{HeaderMap, StatusCode, Uri};
use std::collections::BTreeMap;
pub fn handshake(uri: &Uri, headers: &HeaderMap) -> Result<BTreeMap<String, String>, StatusCode> {
    let query = uri.query().unwrap_or_default().replace('+', "%2B");
    if query.contains(';')
        || query.split('%').skip(1).any(|part| {
            let bytes = part.as_bytes();
            bytes.len() < 2 || !bytes[..2].iter().all(u8::is_ascii_hexdigit)
        })
    {
        return Err(StatusCode::BAD_REQUEST);
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_and_admin_handshake_preserve_ids_and_session_overrides() {
        let mut headers = HeaderMap::new();
        let parse = |path: &str, headers: &HeaderMap| handshake(&path.parse().unwrap(), headers);
        for path in [
            "/ws",
            "/ws?chatId=%20",
            "/ws?chatId=%zz",
            "/ws?chatId=room%",
            "/ws?chatId=x;y",
        ] {
            assert_eq!(parse(path, &headers), Err(StatusCode::BAD_REQUEST));
        }
        assert!(parse("/admin/notifications/ws", &headers).unwrap().is_empty());
        headers.insert("x-app-session-kind", " demo ".parse().unwrap());
        let attrs = parse("/ws?chatId=event%3Aone+two&chatId=other&userId=%20alice", &headers).unwrap();
        assert_eq!(attrs["chatId"], "event:one+two");
        assert_eq!(attrs["userId"], "alice");
        assert_eq!(attrs["sessionKind"], "demo");
        let admin = parse("/admin/notifications/ws?sessionKind=real", &headers).unwrap();
        assert_eq!(admin, BTreeMap::from([("sessionKind".into(), "real".into())]));
    }
}
