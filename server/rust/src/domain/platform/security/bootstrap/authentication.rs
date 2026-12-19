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
            w.identity != identity || now.duration_since(w.started) >= Duration::from_secs(60)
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
