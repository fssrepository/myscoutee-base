use crate::common::bootstrap::Error;
use crate::domain::accounts::{AuthenticatedActor, MEDIA_COOKIE, MediaSessions, SESSION_HEADER};
use axum::http::{HeaderMap, Method, Uri, header};
use base64::{
    Engine,
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
};

use ring::{
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use subtle::ConstantTimeEq;
pub fn cookie(h: &HeaderMap) -> &str {
    h.get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|s| s.trim().strip_prefix("myscoutee_media_session="))
        .unwrap_or_default()
}
fn hash(value: &str) -> String {
    hex::encode(digest(&SHA256, value.as_bytes()))
}
#[cfg(feature = "transport")]
#[derive(Clone)]
pub(crate) struct VerifiedViewer(pub String);

pub async fn authenticate_media(
    h: &HeaderMap,
    demo: bool,
    sessions: &impl MediaSessions,
) -> Result<Option<String>, Error> {
    let value = cookie(h);
    if value.len() > 512 || value.starts_with("demo.") != demo {
        return Ok(None);
    }
    let Some((id, token)) = value.strip_prefix("demo.").unwrap_or(value).split_once('.') else {
        return Ok(None);
    };
    if id.is_empty()
        || token.len() != 64
        || !token
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Ok(None);
    }
    let Some(user) = URL_SAFE_NO_PAD
        .decode(id)
        .or_else(|_| URL_SAFE.decode(id))
        .ok()
        .and_then(|v| String::from_utf8(v).ok())
    else {
        return Ok(None);
    };
    sessions.authenticate_media_token(&user, &hash(value)).await
}
pub async fn issue_for_profile_read(
    method: &Method,
    uri: &Uri,
    h: &HeaderMap,
    secure: bool,
    demo: bool,
    actor: &AuthenticatedActor,
    sessions: &impl MediaSessions,
) -> Result<Option<header::HeaderValue>, Error> {
    if method != Method::GET
        || !uri.path().ends_with("/auth/me")
        || (!demo && !actor.account_credential)
    {
        return Ok(None);
    }
    let Some(id) = h
        .get(SESSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.trim().is_empty())
    else {
        return Ok(None);
    };
    let Some(active) = sessions.media_token(&actor.user_id, id).await? else {
        return Ok(None);
    };
    let old = cookie(h);
    if !old.is_empty()
        && old.starts_with("demo.") == demo
        && bool::from(active.hash.as_bytes().ct_eq(hash(old).as_bytes()))
    {
        return Ok(None);
    }
    let mut buf = [0u8; 32];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| "media token generation failed")?;
    let value = format!(
        "{}{}.{}",
        if demo { "demo." } else { "" },
        URL_SAFE_NO_PAD.encode(&actor.user_id),
        hex::encode(buf)
    );
    if !sessions
        .replace_media_token(&actor.user_id, id, &hash(&value))
        .await?
    {
        return Ok(None);
    }
    Ok(Some(
        format!(
            "{MEDIA_COOKIE}={value}; Path=/; HttpOnly; SameSite=Strict{}",
            if secure { "; Secure" } else { "" }
        )
        .parse()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::accounts::MediaToken;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Sessions(Mutex<String>);
    impl MediaSessions for Sessions {
        async fn media_token(&self, _: &str, _: &str) -> Result<Option<MediaToken>, Error> {
            Ok(Some(MediaToken {
                hash: self.0.lock().unwrap().clone(),
            }))
        }
        async fn replace_media_token(&self, _: &str, _: &str, hash: &str) -> Result<bool, Error> {
            *self.0.lock().unwrap() = hash.into();
            Ok(true)
        }
        async fn authenticate_media_token(
            &self,
            user: &str,
            hash: &str,
        ) -> Result<Option<String>, Error> {
            Ok((!hash.is_empty() && self.0.lock().unwrap().as_str() == hash).then(|| user.into()))
        }
    }
    #[tokio::test]
    async fn media_cookie_bound_to_mode_and_active_session() {
        let actor = AuthenticatedActor {
            user_id: "Ági".into(),
            email: String::new(),
            authorities: vec![],
            identity: None,
            account_credential: false,
        };
        let sessions = Sessions::default();
        let mut headers = HeaderMap::new();
        headers.insert(SESSION_HEADER, "one".parse().unwrap());
        let path = Uri::from_static("/api/auth/me");
        let cookie =
            issue_for_profile_read(&Method::GET, &path, &headers, true, true, &actor, &sessions)
                .await
                .unwrap()
                .unwrap();
        let text = cookie.to_str().unwrap();
        assert!(text.contains("HttpOnly") && text.contains("Secure") && text.contains("=demo."));
        assert_eq!(sessions.0.lock().unwrap().len(), 64);
        headers.insert(
            header::COOKIE,
            text.split(';').next().unwrap().parse().unwrap(),
        );
        assert_eq!(
            authenticate_media(&headers, true, &sessions)
                .await
                .unwrap()
                .as_deref(),
            Some("Ági")
        );
        assert!(
            authenticate_media(&headers, false, &sessions)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            issue_for_profile_read(&Method::GET, &path, &headers, true, true, &actor, &sessions)
                .await
                .unwrap()
                .is_none()
        );
        sessions.0.lock().unwrap().clear();
        assert!(
            authenticate_media(&headers, true, &sessions)
                .await
                .unwrap()
                .is_none()
        );
    }
}
