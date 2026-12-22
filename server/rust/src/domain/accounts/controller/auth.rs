use crate::{
    common::{bootstrap::header, security::media::issue_for_profile_read},
    domain::{
        accounts::{AccountLogin, Login, LoginError, LoginRequest, Principal, SESSION_HEADER},
        localization::Cache,
        notifications::{NotificationDelivery, Outbox},
    },
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, State, rejection::JsonRejection},
    http::{HeaderMap, Method, StatusCode, Uri, header as headers},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{net::SocketAddr, sync::Arc};

pub type Profile = fn(
    mongodb::Database,
    Principal,
    Uri,
    Value,
) -> futures_util::future::BoxFuture<'static, Result<Value, StatusCode>>;
#[derive(Clone)]
struct StateData {
    login: Arc<AccountLogin>,
    profile: Option<Profile>,
}
pub fn routes(login: Arc<AccountLogin>, profile: Option<Profile>, labels: [Cache; 2]) -> Router {
    Router::new()
        .route(
            "/auth/session/login",
            post(register).layer(axum::Extension(labels.clone())),
        )
        .route(
            "/auth/me/logout",
            post(logout).layer(axum::Extension(labels)),
        )
        .route("/auth/me", get(me))
        .route("/auth/me/profile-ext", get(me))
        .with_state(StateData {
            login: login.clone(),
            profile,
        })
        .merge(
            Router::new()
                .route("/auth/me/profile", axum::routing::patch(interface_mode))
                .with_state(login),
        )
}
async fn register(
    axum::Extension(labels): axum::Extension<[Cache; 2]>,
    State(state): State<StateData>,
    uri: Uri,
    h: HeaderMap,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    body: Result<Json<LoginRequest>, JsonRejection>,
) -> Result<Response, StatusCode> {
    let Json(req) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    let id = header(&h, SESSION_HEADER);
    if id.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let accounts = state.login.select(&uri, &h);
    let p = accounts.proof(&uri, &h, &req).await?;
    let login = Login {
        user_id: p.actor.user_id.clone(),
        session_id: id.into(),
        attempt_id: req.attempt_id,
        provider: p.provider.clone(),
        agent: header(&h, "user-agent").into(),
        address: addr.ip().to_string(),
        alert_path: p.alert_path().into(),
        email_verified: p.verified,
        profile: p.session_profile(),
    };
    let outbox = Outbox {
        routing: state.login.notifications,
        db: accounts.db(),
        firebase: state.login.config.firebase_enabled(),
        demo: accounts.sessions.demo,
        group: None,
    };
    let alerts = &outbox;
    let has_account = p.user.is_some();
    let catalog = labels[usize::from(accounts.sessions.demo)]
        .messages(crate::common::bootstrap::header(&h, "accept-language"))
        .await
        .snapshot();
    let accept = header(&h, "accept-language");
    let translations = &catalog;
    let mut result = accounts
        .sessions
        .register(login, |op, mut intent| async move {
            if has_account {
                intent.title = translations
                    .request_message(accept, &intent.payload["notification_title_key"])
                    .unwrap_or_default()
                    .into();
                intent.body = translations
                    .request_message(accept, &intent.payload["notification_message_key"])
                    .unwrap_or_default()
                    .replace("{clientLabel}", &intent.payload["clientLabel"]);
                alerts.enqueue_once(&op, &intent).await?;
            }
            Ok(())
        })
        .await
        .map_err(|e| match e {
            LoginError::Invalid => StatusCode::BAD_REQUEST,
            LoginError::Conflict => StatusCode::CONFLICT,
            LoginError::Inactive => StatusCode::UNAUTHORIZED,
            LoginError::Storage => StatusCode::SERVICE_UNAVAILABLE,
        })?;
    if !result.accepted {
        result.message = catalog
            .request_message(accept, "account.login.session.limit")
            .map(str::to_owned);
    }
    let status = if result.accepted {
        StatusCode::OK
    } else {
        StatusCode::CONFLICT
    };
    Ok((
        status,
        [
            (headers::CACHE_CONTROL, "no-store"),
            (headers::PRAGMA, "no-cache"),
        ],
        Json(result),
    )
        .into_response())
}
async fn logout(
    axum::Extension(labels): axum::Extension<[Cache; 2]>,
    State(state): State<StateData>,
    uri: Uri,
    h: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Value>, StatusCode> {
    if !body.is_empty()
        && !serde_json::from_slice::<Value>(&body).is_ok_and(|v| v.is_null() || v.is_object())
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let accounts = state.login.select(&uri, &h);
    let p = accounts.identify(&uri, &h).await?;
    let Some(profile) = p
        .user
        .as_ref()
        .and_then(|u| u.get_str("userId").ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
    else {
        return Ok(Json(
            json!({"submitted":false,"message":labels[usize::from(accounts.sessions.demo)].messages(crate::common::bootstrap::header(&h,"accept-language")).await.snapshot().request_message(header(&h,"accept-language"),"account.logout.error")}),
        ));
    };
    accounts
        .sessions
        .logout(&p.actor.user_id, profile, &p.session_id)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(Json(json!({"submitted":true,"message":null})))
}
async fn me(
    State(state): State<StateData>,
    method: Method,
    uri: Uri,
    h: HeaderMap,
) -> Result<Response, StatusCode> {
    let accounts = state.login.select(&uri, &h);
    let mut p = accounts.identify(&uri, &h).await?;
    let extended = uri.path() == "/auth/me/profile-ext";
    if extended {
        super::account_location::loaded_location(
            &uri,
            &accounts,
            &mut p,
            accounts.sessions.demo || state.login.config.member_fallback(),
        )
        .await?
    }
    let cookie = issue_for_profile_read(
        &method,
        &uri,
        &h,
        uri.scheme_str() == Some("https"),
        accounts.sessions.demo,
        &p.actor,
        &accounts.sessions,
    )
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let requested = crate::domain::accounts::query(&uri, "userId").unwrap_or_default();
    let result = match (p.profile(&requested), state.profile) {
        (Some(value), Some(extend)) => Some(extend(accounts.db().clone(), p, uri, value).await?),
        (Some(Value::Object(mut obj)), None) if extended => {
            let counters = obj.remove("counterOverrides");
            Some(json!({"profileExt":{"profile":obj},"counterOverrides":counters}))
        }
        (value, _) => value,
    };
    let mut response = result.map_or_else(
        || StatusCode::OK.into_response(),
        |v| Json(v).into_response(),
    );
    if extended {
        response.headers_mut().insert(
            headers::CACHE_CONTROL,
            axum::http::HeaderValue::from_static("no-store"),
        );
    }
    if let Some(value) = cookie {
        response.headers_mut().insert(headers::SET_COOKIE, value);
    }
    Ok(response)
}
pub struct Authenticated {
    pub db: mongodb::Database,
    pub principal: Principal,
    pub optional: bool,
    pub demo: bool,
    pub redis: crate::common::redis::Client,
}
impl axum::extract::FromRequestParts<Arc<AccountLogin>> for Authenticated {
    type Rejection = StatusCode;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        login: &Arc<AccountLogin>,
    ) -> Result<Self, StatusCode> {
        let a = login.select(&parts.uri, &parts.headers);
        #[cfg(feature = "transport")]
        let delegated = crate::domain::accounts::transport::public_authorization::delegated(parts);
        #[cfg(not(feature = "transport"))]
        let delegated: Option<Principal> = None;
        let principal = match delegated {
            Some(actor) => actor,
            None => a.identify(&parts.uri, &parts.headers).await?,
        };
        Ok(Self {
            db: a.db().clone(),
            principal,
            optional: a.sessions.demo || login.config.member_fallback(),
            demo: a.sessions.demo,
            redis: login.databases.redis.clone(),
        })
    }
}

pub struct Operator(pub Authenticated);
impl axum::extract::FromRequestParts<Arc<AccountLogin>> for Operator {
    type Rejection = StatusCode;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        login: &Arc<AccountLogin>,
    ) -> Result<Self, StatusCode> {
        let account = Authenticated::from_request_parts(parts, login).await?;
        if !account.principal.operator
            || account.demo
                && !account
                    .principal
                    .user
                    .as_ref()
                    .is_some_and(|p| p.get_bool("operator") == Ok(true))
        {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(Self(account))
    }
}

impl Authenticated {
    pub fn selected_id(&self) -> Option<&str> {
        self.principal
            .user
            .as_ref()?
            .get_str("userId")
            .ok()
            .map(str::trim)
            .filter(|id| !id.is_empty())
    }
    pub async fn require_edit(&self, subject: &str) -> Result<(), StatusCode> {
        self.require_profile_policy(subject, "user.profile.edit")
            .await
    }
    pub async fn require_profile_policy(
        &self,
        subject: &str,
        policy: &str,
    ) -> Result<(), StatusCode> {
        let actor = self.selected_id().ok_or(StatusCode::FORBIDDEN)?;
        if actor != subject {
            return Err(StatusCode::FORBIDDEN);
        }
        if self.optional
            || crate::domain::access::access_control::allows(
                &self.db,
                policy,
                actor,
                subject,
                subject,
                &[],
            )
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        {
            Ok(())
        } else {
            Err(StatusCode::FORBIDDEN)
        }
    }
}

async fn interface_mode(a: Authenticated, Json(body): Json<Value>) -> Result<(), StatusCode> {
    let id = body["id"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .ok_or(StatusCode::BAD_REQUEST)?;
    let mode = body["interfaceMode"]
        .as_str()
        .filter(|s| matches!(*s, "lite" | "advanced"))
        .ok_or(StatusCode::BAD_REQUEST)?;
    a.require_edit(id).await?;
    a.db.collection::<mongodb::bson::Document>("users")
        .update_one(
            mongodb::bson::doc! {"userId":id},
            mongodb::bson::doc! {"$set":{"interfaceMode":mode}},
        )
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(())
}
