use crate::{common::bootstrap::header, common::distinct_ids};
use axum::http::HeaderMap;
use std::sync::atomic::{AtomicBool, Ordering};
pub struct Runtime {
    pub operator_user: String,
    pub bootstrap_email: String,
    pub password_sha256: String,
    pub insecure: bool,
    pub firebase_account_path: String,
    pub startup_firebase: bool,
    pub chat_only: bool,
    pub demo_mcp: bool,
    pub member_user: String,
    pub facebook_app_secret: String,
    pub manual_redirect_uris: Vec<String>,
    pub allowed_origins: Vec<String>,
    deployment_firebase: AtomicBool,
}
impl Runtime {
    pub fn load() -> Self {
        let env =
            |name: &str, fallback: &str| std::env::var(name).unwrap_or_else(|_| fallback.into());
        let flag = |name: &str, fallback: bool| {
            std::env::var(name)
                .map(|v| v.eq_ignore_ascii_case("true"))
                .unwrap_or(fallback)
        };
        let prod = env("SPRING_PROFILES_ACTIVE", "dev") == "prod";
        let (member, path, origins) = if prod {
            (
                "",
                "/run/secrets/firebase-service-account.json",
                "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080",
            )
        } else {
            (
                "member1@myscoutee.local",
                "../../secrets/firebase-service-account.json",
                "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200",
            )
        };
        Self {
            operator_user: env("OPERATOR_USER", ""),
            bootstrap_email: env("OPERATOR_BOOTSTRAP_EMAIL", ""),
            password_sha256: env("OPERATOR_BOOTSTRAP_PASSWORD_SHA256", ""),
            insecure: flag("OPERATOR_BOOTSTRAP_ALLOW_INSECURE", !prod),
            firebase_account_path: env("FIREBASE_SERVICE_ACCOUNT_PATH", path),
            startup_firebase: flag("FIREBASE_ENABLED", prod),
            chat_only: flag("CHAT_ONLY_MODE", false),
            demo_mcp: flag("CONFIG_MCP_DEMO_ENABLED", !prod),
            member_user: env("MEMBER_USER", member),
            facebook_app_secret: env("FACEBOOK_APP_SECRET", ""),
            manual_redirect_uris: if prod {
                vec![]
            } else {
                vec![
                    "http://127.0.0.1:6274/oauth/callback".into(),
                    "http://localhost:6274/oauth/callback".into(),
                ]
            },
            allowed_origins: distinct_ids(
                env("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS", origins).split([',', ';']),
            ),
            deployment_firebase: AtomicBool::new(false),
        }
    }
    pub fn operator_users(&self) -> Vec<String> {
        distinct_ids(self.operator_user.split([',', ';']))
    }
    pub fn is_operator(&self, user: &str) -> bool {
        self.operator_users()
            .iter()
            .any(|u| u.eq_ignore_ascii_case(user.trim()))
    }
    pub fn set_deployment_firebase(&self, value: bool) {
        self.deployment_firebase.store(value, Ordering::Release)
    }
    pub fn firebase_enabled(&self) -> bool {
        self.startup_firebase || self.deployment_firebase.load(Ordering::Acquire)
    }
    pub fn mcp_demo_enabled(&self) -> bool {
        self.demo_mcp && !self.firebase_enabled()
    }
    pub fn member_fallback(&self) -> bool {
        !self.firebase_enabled() && !self.member_user.trim().is_empty()
    }
    pub fn password_allowed(&self, secure: bool, headers: &HeaderMap) -> bool {
        self.insecure
            || secure
            || header(headers, "x-forwarded-proto")
                .split(',')
                .next()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case("https"))
    }
}
impl Runtime {
    pub fn operator_notification_recipients(
        &self,
    ) -> crate::domain::platform::OperatorNotificationRecipientsDto {
        crate::domain::platform::OperatorNotificationRecipientsDto {
            users: self.operator_users(),
            bootstrap_email: self.bootstrap_email.clone(),
        }
    }
}
