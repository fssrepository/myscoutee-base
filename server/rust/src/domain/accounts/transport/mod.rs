use crate::common::transport::{bounded, token_valid};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
pub const REGISTER: &str = "/_internal/v1/accounts/devices/register";
pub const REMOVE: &str = "/_internal/v1/accounts/devices/remove";
pub const DEVICE_AUDIENCE: &str = "accounts:account-devices";
pub const MEDIA_AUDIENCE: &str = "accounts:media-sessions";
pub const ACCEPTS: &str = "/_internal/v1/accounts/media-sessions/accepts";
pub const CURRENT: &str = "/_internal/v1/accounts/media-sessions/current";
pub const REPLACE: &str = "/_internal/v1/accounts/media-sessions/replace";
pub const DELEGATION: &str = "/_internal/v1/accounts/actor-delegation";
pub const DERIVE: &str = "accounts:actor-delegation:derive";
pub const MAX_DEVICE_REQUEST: usize = 32768;
pub const MAX_REQUEST: usize = 16384;
pub const MAX_RESPONSE: usize = 16384;
fn id(s: &str) -> bool {
    !s.trim().is_empty() && bounded(s, 512)
}
fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub user_id: String,
    pub device_id: Option<String>,
    pub firebase_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}
impl Device {
    pub fn valid(&self) -> bool {
        let d = self.device_id.as_deref().unwrap_or("");
        let token = self.firebase_token.as_deref().unwrap_or("");
        id(&self.user_id)
            && bounded(d, 512)
            && bounded(token, 8192)
            && (!d.trim().is_empty() || !token.trim().is_empty())
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaRequest {
    pub user_id: String,
    pub session_id: Option<String>,
    pub token_hash: Option<String>,
}
impl MediaRequest {
    pub fn valid(&self, path: &str) -> bool {
        let session = self.session_id.as_deref().is_some_and(id);
        let hash = self.token_hash.as_deref().is_some_and(digest);
        id(&self.user_id)
            && match path {
                ACCEPTS => hash,
                CURRENT => session,
                REPLACE => session && hash,
                _ => false,
            }
    }
}
#[derive(Serialize, Deserialize)]
pub struct Token {
    pub found: bool,
    pub hash: Option<String>,
}
impl Token {
    pub fn valid(&self) -> bool {
        self.hash.as_deref().is_none_or(|v| self.found && digest(v))
    }
}
#[derive(Serialize, Deserialize)]
pub struct Operation {
    pub audience: String,
    pub method: String,
    pub path: String,
}
impl Operation {
    pub fn valid(&self) -> bool {
        !self.audience.trim().is_empty()
            && bounded(&self.audience, 256)
            && self.method == "POST"
            && self.path.strip_prefix("/_internal/v1/").is_some_and(|s| {
                (1..=256).contains(&s.len())
                    && s.bytes().all(|b| {
                        b.is_ascii_lowercase()
                            || b.is_ascii_digit()
                            || matches!(b, b'/' | b'_' | b'-')
                    })
            })
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationRequest {
    pub parent: String,
    pub operation: Operation,
    pub body_digest: String,
}
impl DelegationRequest {
    pub fn valid(&self) -> bool {
        bounded(&self.parent, 8192) && self.operation.valid() && digest(&self.body_digest)
    }
}
#[derive(Serialize, Deserialize)]
pub struct ClientPolicy {
    pub token: String,
    pub audiences: HashSet<String>,
    pub operations: Vec<Operation>,
}
impl ClientPolicy {
    pub fn valid(&self) -> bool {
        token_valid(&self.token)
            && (1..=512).contains(&self.audiences.len())
            && self.operations.len() <= 512
            && self
                .audiences
                .iter()
                .all(|s| !s.trim().is_empty() && bounded(s, 256))
            && self.operations.iter().all(Operation::valid)
    }
}
pub mod account_consents;
pub mod account_devices;
pub mod account_notifications;
pub mod actor_delegation;
pub mod public_authorization;
