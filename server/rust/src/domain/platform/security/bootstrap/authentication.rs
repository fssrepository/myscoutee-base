use crate::common::bootstrap::Error;
use crate::domain::platform::Runtime;
use axum::http::StatusCode;
use ring::digest::{SHA256, digest};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
struct Window {
    identity: String,
    started: Instant,
    failed: u32,
}
#[derive(Default)]
pub struct Bootstrap(Mutex<Option<Window>>);
pub struct BootstrapAccount<T> {
    pub account: T,
    pub enabled: bool,
    pub non_locked: bool,
}
impl Bootstrap {
    pub fn check(&self, c: &Runtime, email: &str, password: &str) -> Result<String, StatusCode> {
        let subject = c.bootstrap_email.trim().to_lowercase();
        let hex = |s: &str, n: usize| {
            s.len() == n
                && s.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        };
        if subject != c.operator_user.trim().to_lowercase()
            || !subject
                .strip_prefix("operator-")
                .and_then(|s| s.strip_suffix("@deployment.invalid"))
                .is_some_and(|s| hex(s, 24))
            || !hex(&c.password_sha256, 64)
            || subject != email.trim().to_lowercase()
        {
            return Err(StatusCode::NOT_FOUND);
        }
        if password.trim().is_empty() || password.encode_utf16().count() > 512 {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let mut lock = self.0.lock().unwrap();
        let now = Instant::now();
        let identity = format!("{}:{}", subject, c.password_sha256);
        if lock.as_ref().is_none_or(|w| {
            w.identity != identity
                || now < w.started
                || now.duration_since(w.started) >= Duration::from_secs(60)
        }) {
            *lock = Some(Window {
                identity,
                started: now,
                failed: 0,
            })
        }
        let w = lock.as_mut().unwrap();
        if w.failed >= 5 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        if !bool::from(
            digest(&SHA256, password.as_bytes())
                .as_ref()
                .ct_eq(&hex::decode(&c.password_sha256).unwrap()),
        ) {
            w.failed += 1;
            return Err(StatusCode::UNAUTHORIZED);
        }
        w.failed = 0;
        w.started = now;
        Ok(subject)
    }
    pub async fn authenticate<T, F: Future<Output = Result<Option<BootstrapAccount<T>>, Error>>>(
        &self,
        c: &Runtime,
        email: &str,
        password: &str,
        load_or_create: impl FnOnce(String) -> F,
    ) -> Result<T, StatusCode> {
        let subject = self.check(c, email, password)?;
        let value = load_or_create(subject)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        value
            .filter(|v| v.enabled && v.non_locked)
            .map(|v| v.account)
            .ok_or(StatusCode::UNAUTHORIZED)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMAIL: &str = "operator-0123456789abcdef01234567@deployment.invalid";

    fn config() -> Runtime {
        let mut c = Runtime::load();
        c.operator_user = EMAIL.into();
        c.bootstrap_email = EMAIL.into();
        c.password_sha256 = hex::encode(digest(&SHA256, b"fixture"));
        c
    }

    #[test]
    fn only_a_provisioned_identity_starts_a_window() {
        let auth = Bootstrap::default();
        for (user, email, password, login) in [
            ("other", EMAIL, "x", EMAIL),
            (EMAIL, EMAIL, &"g".repeat(64), EMAIL),
            ("other", "other", "x", "other"),
            (EMAIL, EMAIL, "x", EMAIL),
            (EMAIL, EMAIL, &"A".repeat(64), EMAIL),
            (EMAIL, EMAIL, &"0".repeat(64), "other"),
        ] {
            let mut c = config();
            c.operator_user = user.into();
            c.bootstrap_email = email.into();
            c.password_sha256 = password.into();
            assert_eq!(auth.check(&c, login, "fixture"), Err(StatusCode::NOT_FOUND));
        }
        let c = config();
        for invalid in ["   ", &"😀".repeat(257)] {
            assert_eq!(auth.check(&c, EMAIL, invalid), Err(StatusCode::UNAUTHORIZED));
        }
        assert!(auth.0.lock().unwrap().is_none());
    }

    #[test]
    fn five_failures_expire_and_reset_after_success_or_credential_change() {
        let mut c = config();
        let auth = Bootstrap::default();
        for _ in 0..5 {
            assert_eq!(auth.check(&c, EMAIL, "wrong"), Err(StatusCode::UNAUTHORIZED));
        }
        assert_eq!(auth.check(&c, EMAIL, "fixture"), Err(StatusCode::TOO_MANY_REQUESTS));
        auth.0.lock().unwrap().as_mut().unwrap().started = Instant::now() - Duration::from_secs(60);
        assert_eq!(auth.check(&c, EMAIL, "wrong"), Err(StatusCode::UNAUTHORIZED));
        assert_eq!(auth.0.lock().unwrap().as_ref().unwrap().failed, 1);
        assert_eq!(auth.check(&c, &EMAIL.to_uppercase(), "fixture").unwrap(), EMAIL);
        assert_eq!(auth.0.lock().unwrap().as_ref().unwrap().failed, 0);
        auth.0.lock().unwrap().as_mut().unwrap().started = Instant::now() + Duration::from_secs(60);
        assert_eq!(auth.check(&c, EMAIL, "wrong"), Err(StatusCode::UNAUTHORIZED));
        assert!(auth.0.lock().unwrap().as_ref().unwrap().started <= Instant::now());
        let replacement = "😀".repeat(256);
        c.password_sha256 = hex::encode(digest(&SHA256, replacement.as_bytes()));
        assert_eq!(auth.check(&c, EMAIL, &replacement).unwrap(), EMAIL);
    }

    #[tokio::test]
    async fn only_enabled_unlocked_accounts_are_returned() {
        let c = config();
        let auth = Bootstrap::default();
        for (enabled, non_locked) in [(true, true), (true, false), (false, true)] {
            let result = auth.authenticate(&c, EMAIL, "fixture", |account| async move {
                Ok(Some(BootstrapAccount { account, enabled, non_locked }))
            }).await;
            if enabled && non_locked {
                assert_eq!(result.unwrap(), EMAIL);
            } else {
                assert_eq!(result, Err(StatusCode::UNAUTHORIZED));
            }
        }
        let missing = auth.authenticate(&c, EMAIL, "fixture", |_| async {
            Ok(None::<BootstrapAccount<()>>)
        }).await;
        assert_eq!(missing, Err(StatusCode::UNAUTHORIZED));
        let failure = auth.authenticate::<(), _>(&c, EMAIL, "fixture", |_| async {
            Err("lookup unavailable".into())
        }).await;
        assert_eq!(failure, Err(StatusCode::INTERNAL_SERVER_ERROR));
    }
}
