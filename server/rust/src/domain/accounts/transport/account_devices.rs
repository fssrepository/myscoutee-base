use super::{
    DELEGATION, DERIVE, DEVICE_AUDIENCE, DelegationRequest, Device, MAX_DEVICE_REQUEST,
    MAX_REQUEST, MAX_RESPONSE, Operation, REGISTER, REMOVE,
    actor_delegation::{Issuer, Verifier, hash, random_id},
};
use crate::{
    common::{
        bootstrap::{Databases, Error},
        transport::{Binding, Call, Client, Internal, Mode, Principal, Receipt, bounded},
    },
    domain::{
        access::transport::audience,
        accounts::{AccountDevices, Devices},
    },
};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    middleware,
    routing::post,
};
use mongodb::bson::{Document, doc};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub const ACCOUNT_DEVICES: Binding = Binding {
    name: "account-devices",
    credential: "COMMAND_TOKEN",
};
pub const DEVICE_PATH: &str = "/activities/chats/devices";
const ACTOR: &str = "X-MyScoutee-Actor-Delegation";
const NONCE: &str = "X-MyScoutee-Parent-Nonce";
const PATH: &str = "X-MyScoutee-Parent-Path";
const FORBIDDEN: StatusCode = StatusCode::FORBIDDEN;
const UNAVAILABLE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
#[derive(Clone)]
pub struct ParentProof {
    pub(super) client: Arc<Client>,
    pub(super) token: String,
    pub(super) nonce: String,
    pub(super) path: String,
}
#[cfg(test)]
impl ParentProof {
    pub(crate) fn for_test(client: Arc<Client>) -> Self {
        Self {
            client,
            token: "mock-parent".into(),
            nonce: "mock-request".into(),
            path: DEVICE_PATH.into(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Derived {
    token: String,
}
fn operation(path: &str) -> Operation {
    Operation {
        audience: DEVICE_AUDIENCE.into(),
        method: "POST".into(),
        path: path.into(),
    }
}
fn header<'a>(h: &'a HeaderMap, name: &str) -> Result<&'a str, StatusCode> {
    if h.get_all(name).iter().count() != 1 {
        return Err(FORBIDDEN);
    }
    h.get(name).and_then(|v| v.to_str().ok()).ok_or(FORBIDDEN)
}

pub(super) fn broker(issuer: Arc<Issuer>) -> Result<Router, Error> {
    let clients = issuer
        .clients
        .iter()
        .map(|(k, p)| (k.clone(), p.token.clone()))
        .collect();
    let guard = Internal::new(clients, DERIVE.to_owned())?;
    Ok(Router::new()
        .route(DELEGATION, post(derive_device))
        .with_state((issuer, Arc::new(Verifier::new()?)))
        .layer(DefaultBodyLimit::max(MAX_REQUEST))
        .route_layer(middleware::from_fn_with_state(
            Arc::new(guard),
            Internal::verify,
        )))
}

async fn derive_device(
    State((issuer, verifier)): State<(Arc<Issuer>, Arc<Verifier>)>,
    Extension(p): Extension<Principal>,
    h: HeaderMap,
    Json(q): Json<DelegationRequest>,
) -> Result<Json<Derived>, StatusCode> {
    let policy = issuer.clients.get(&p.caller).ok_or(FORBIDDEN)?;
    let path = header(&h, PATH)?;
    let aud = audience(&p.caller);
    if !q.valid() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let op = q.operation;
    let method = match op.path.as_str() {
        REGISTER => "POST",
        REMOVE => "DELETE",
        _ => return Err(FORBIDDEN),
    };
    if path.split('?').next() != Some(DEVICE_PATH)
        || !policy.audiences.contains(&aud)
        || op.audience != DEVICE_AUDIENCE
        || op.method != "POST"
        || !policy.operations.iter().any(|allowed| {
            allowed.path == op.path
                && allowed.method == op.method
                && allowed.audience == op.audience
        })
    {
        return Err(FORBIDDEN);
    }
    let mut claims = verifier
        .verify(
            &q.parent,
            p.mode,
            &Operation {
                audience: aud,
                method: method.into(),
                path: path.into(),
            },
            header(&h, NONCE)?.as_bytes(),
        )
        .map_err(|_| FORBIDDEN)?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    claims.jti = random_id().map_err(|_| UNAVAILABLE)?;
    claims.iat = now;
    claims.nbf = now;
    claims.aud = vec![op.audience];
    claims.method = op.method;
    claims.path = op.path;
    claims.body_sha256 = q.body_digest;
    Ok(Json(Derived {
        token: issuer.encode(claims).map_err(|_| UNAVAILABLE)?,
    }))
}

pub struct RemoteDevices<'a> {
    pub owner: &'a Client,
    pub parent: &'a ParentProof,
    pub demo: bool,
}
impl RemoteDevices<'_> {
    async fn send(&self, path: &str, command: Device) -> Result<(), Error> {
        let body = serde_json::to_vec(&command)?;
        if !command.valid()
            || command.platform.as_ref().is_some_and(|s| !bounded(s, 512))
            || body.len() > MAX_DEVICE_REQUEST
        {
            return Err("invalid device command".into());
        }
        let mode = if self.demo { Mode::Demo } else { Mode::Real };
        let q = DelegationRequest {
            parent: self.parent.token.clone(),
            operation: operation(path),
            body_digest: hash(&body),
        };
        let data = serde_json::to_vec(&q)?;
        if data.len() > MAX_REQUEST {
            return Err("invalid device delegation".into());
        }
        let mut headers = HeaderMap::new();
        headers.insert(NONCE, self.parent.nonce.parse()?);
        headers.insert(PATH, self.parent.path.parse()?);
        let grant: Derived = self
            .parent
            .client
            .exchange(Call {
                path: DELEGATION,
                operation: DERIVE,
                mode,
                body: Some(data),
                headers,
                max_response: MAX_RESPONSE,
            })
            .await?;
        if grant.token.is_empty() || grant.token.len() > 8192 {
            return Err("invalid device delegation".into());
        }
        let mut headers = HeaderMap::new();
        headers.insert(ACTOR, grant.token.parse()?);
        let ack: Receipt = self
            .owner
            .exchange(Call {
                path,
                operation: DEVICE_AUDIENCE,
                mode,
                body: Some(body),
                headers,
                max_response: MAX_RESPONSE,
            })
            .await?;
        if !ack.completed {
            return Err("device update not confirmed".into());
        }
        Ok(())
    }
}
impl AccountDevices for RemoteDevices<'_> {
    async fn register(
        &self,
        user: &str,
        id: &str,
        token: &str,
        platform: &str,
        enabled: Option<bool>,
    ) -> Result<(), Error> {
        self.send(
            REGISTER,
            Device {
                user_id: user.into(),
                device_id: Some(id.into()),
                firebase_token: Some(token.into()),
                platform: Some(platform.into()),
                enabled,
            },
        )
        .await
    }
    async fn remove(&self, user: &str, id: &str, token: &str) -> Result<(), Error> {
        self.send(
            REMOVE,
            Device {
                user_id: user.into(),
                device_id: Some(id.into()),
                firebase_token: Some(token.into()),
                platform: None,
                enabled: None,
            },
        )
        .await
    }
}
pub fn routes(db: &Databases) -> Result<Router, Error> {
    let mut app = Router::new();
    let verifier = Arc::new(Verifier::new()?);
    for path in [REGISTER, REMOVE] {
        app = app.route(
            path,
            post(handle).with_state((db.clone(), verifier.clone(), path)),
        );
    }
    ACCOUNT_DEVICES.protect(app.layer(DefaultBodyLimit::max(MAX_DEVICE_REQUEST)))
}

async fn handle(
    State((db, verifier, path)): State<(Databases, Arc<Verifier>, &'static str)>,
    Extension(p): Extension<Principal>,
    h: HeaderMap,
    body: Bytes,
) -> Result<Json<Receipt>, (StatusCode, Json<serde_json::Value>)> {
    let invalid = || {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"code":"INVALID_REQUEST"})),
        )
    };
    let forbidden = || {
        (
            FORBIDDEN,
            Json(serde_json::json!({"code":"INVALID_DELEGATION"})),
        )
    };
    let unavailable = || {
        (
            UNAVAILABLE,
            Json(serde_json::json!({"code":"DEVICE_UPDATE_UNAVAILABLE"})),
        )
    };
    let q: Device = serde_json::from_slice(&body).map_err(|_| invalid())?;
    if !q.valid()
        || q.platform.as_ref().is_some_and(|s| !bounded(s, 512))
        || path == REMOVE && (q.enabled.is_some() || q.platform.is_some())
    {
        return Err(invalid());
    }
    let token = header(&h, ACTOR).map_err(|_| forbidden())?;
    let c = verifier
        .verify(token, p.mode, &operation(path), &body)
        .map_err(|_| forbidden())?;
    if c.sub != q.user_id {
        return Err(forbidden());
    }
    let database = p.mode.database(&db);
    let user = database
        .collection::<Document>("users")
        .find_one(doc! {"userId":&c.sub})
        .projection(doc! {"accountUserId":1,"workspaceGroupId":1})
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(forbidden)?;
    if user.get_str("accountUserId").ok() != c.account_present.then_some(c.account.as_str())
        || user.get_str("workspaceGroupId").ok()
            != c.workspace_present.then_some(c.workspace.as_str())
    {
        return Err(forbidden());
    }
    let owner = Devices(database);
    let id = q.device_id.as_deref().unwrap_or_default();
    let token = q.firebase_token.as_deref().unwrap_or_default();
    if path == REMOVE {
        owner.remove(&c.sub, id, token).await
    } else {
        owner
            .register(
                &c.sub,
                id,
                token,
                q.platform.as_deref().unwrap_or_default(),
                q.enabled,
            )
            .await
    }
    .map_err(|_| unavailable())?;
    Ok(Json(Receipt { completed: true }))
}
