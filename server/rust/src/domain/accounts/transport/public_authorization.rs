use super::{
    Operation,
    actor_delegation::{Claims, Issuer, Verifier, random_id},
};
use crate::{
    common::{
        bootstrap::{self, Error},
        transport::{Client, Mode, RemoteError, token_valid},
    },
    domain::{
        access::transport as access,
        accounts::{AccountLogin, AuthenticatedActor, Principal, ProfileIdentityDto, query},
    },
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use mongodb::bson::doc;
use std::{
    env,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use subtle::ConstantTimeEq;

const BAD: StatusCode = StatusCode::UNAUTHORIZED;
const UNAVAILABLE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const HEADERS: [&str; 5] = [
    access::CLIENT,
    access::TOKEN,
    access::NONCE,
    access::METHOD,
    access::PEER,
];

fn public_entry(req: &Request) -> bool {
    match req.uri().path() {
        "/landing/content"
        | "/landing/articles"
        | "/help/active"
        | "/privacy/active"
        | "/terms/active"
        | "/explanation/active"
        | "/media/public"
        | "/i18n/bundle" => matches!(*req.method(), Method::GET | Method::HEAD),
        "/public/email/unsubscribe"
        | "/public/email/unsubscribe/status"
        | "/payment-methods/registrations/callback"
        | "/payment/webhooks/stripe"
        | "/payment/webhooks/barion" => true,
        _ => false,
    }
}
fn value<'a>(h: &'a HeaderMap, name: &str) -> Result<&'a str, StatusCode> {
    if h.get_all(name).iter().count() != 1 {
        return Err(BAD);
    }
    h.get(name).and_then(|v| v.to_str().ok()).ok_or(BAD)
}
fn operation(service: &str, req: &Request) -> Operation {
    Operation {
        audience: access::audience(service),
        method: req.method().to_string(),
        path: req
            .uri()
            .path_and_query()
            .map_or("/", |p| p.as_str())
            .into(),
    }
}
async fn exchange(
    State((login, issuer)): State<(Arc<AccountLogin>, Arc<Issuer>)>,
    mut req: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let h = req.headers();
    if !HEADERS.iter().any(|k| h.contains_key(*k)) {
        return Ok(next.run(req).await);
    }
    let name = value(h, access::CLIENT)?.to_owned();
    let nonce = value(h, access::NONCE)?.to_owned();
    let token = value(h, access::TOKEN)?;
    let policy = issuer.clients.get(&name).ok_or(BAD)?;
    let method = value(h, access::METHOD)?
        .parse::<Method>()
        .map_err(|_| BAD)?;
    let peer = value(h, access::PEER)?.parse::<IpAddr>().map_err(|_| BAD)?;
    if req.method() != Method::POST
        || !matches!(
            method,
            Method::GET
                | Method::HEAD
                | Method::POST
                | Method::PUT
                | Method::PATCH
                | Method::DELETE
                | Method::OPTIONS
        )
        || !policy.audiences.contains(&access::audience(&name))
        || nonce.len() != 43
        || !token_valid(&nonce)
        || !bool::from(token.as_bytes().ct_eq(policy.token.as_bytes()))
    {
        return Err(BAD);
    }
    *req.method_mut() = method;
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::new(peer, 0)));
    let a = login.select(req.uri(), req.headers());
    let mode = if a.sessions.demo {
        Mode::Demo
    } else {
        Mode::Real
    };
    let media_user_id = if req.uri().path() == "/media/private" {
        Some(
            crate::common::security::media::authenticate_media(
                req.headers(),
                a.sessions.demo,
                &a.sessions,
            )
            .await
            .map_err(|_| UNAVAILABLE)?
            .ok_or(BAD)?,
        )
    } else {
        None
    };
    let actor = if media_user_id.is_some() || public_entry(&req) {
        None
    } else {
        let p = a.identify(req.uri(), req.headers()).await?;
        if p.user.is_none() || p.actor.user_id.is_empty() {
            return Err(BAD);
        }
        Some(
            issuer
                .issue(&p, mode, operation(&name, &req), nonce.as_bytes())
                .map_err(|_| UNAVAILABLE)?,
        )
    };
    Ok((
        [("cache-control", "no-store")],
        Json(access::Authorization {
            mode,
            actor,
            media_user_id,
        }),
    )
        .into_response())
}
pub fn owner(app: Router, login: Arc<AccountLogin>) -> Result<Router, Error> {
    let issuer = Arc::new(Issuer::new()?);
    Ok(app
        .merge(super::account_devices::broker(issuer.clone())?)
        .layer(middleware::from_fn_with_state((login, issuer), exchange)))
}

struct Receiver {
    name: &'static str,
    client: Arc<Client>,
    verifier: Verifier,
}
async fn receive(
    State(owner): State<Arc<Receiver>>,
    mut req: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    if req.uri().path().starts_with("/_internal/") {
        return Ok(next.run(req).await);
    }
    let nonce = random_id().map_err(|_| UNAVAILABLE)?;
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .ok_or(UNAVAILABLE)?
        .0
        .ip()
        .to_string();
    let response = access::authorize(
        &owner.client,
        owner.name,
        &nonce,
        req.method(),
        req.uri(),
        &peer,
        req.headers(),
    )
    .await
    .map_err(
        |e| match e.downcast_ref::<RemoteError>().map(|r| r.status) {
            Some(401) => BAD,
            Some(403) => StatusCode::FORBIDDEN,
            _ => UNAVAILABLE,
        },
    )?;
    let demo = if req.uri().path() == "/media/private" {
        bootstrap::resolve_demo(req.uri().path(), req.headers(), "", false)
    } else {
        bootstrap::is_demo(
            req.headers(),
            &query(req.uri(), "sessionKind").unwrap_or_default(),
        )
    };
    if (response.mode == Mode::Demo) != demo {
        return Err(StatusCode::FORBIDDEN);
    }
    if req.uri().path() == "/media/private" {
        let user = response.media_user_id.ok_or(BAD)?;
        req.extensions_mut()
            .insert(crate::common::security::media::VerifiedViewer(user));
    } else if let Some(token) = response.actor {
        let c = owner
            .verifier
            .verify(
                &token,
                response.mode,
                &operation(owner.name, &req),
                nonce.as_bytes(),
            )
            .map_err(|_| UNAVAILABLE)?;
        if req.uri().path() == super::account_devices::DEVICE_PATH {
            req.extensions_mut()
                .insert(super::account_devices::ParentProof {
                    token,
                    nonce,
                    path: c.path.clone(),
                    client: owner.client.clone(),
                });
        }
        req.extensions_mut().insert(Arc::new(c));
    } else if !public_entry(&req) {
        return Err(BAD);
    }
    Ok(next.run(req).await)
}
pub fn consumer(app: Router, name: &'static str) -> Result<Router, Error> {
    let client = Client::new(
        &env::var("MYSCOUTEE_DELEGATION_URL")?,
        env::var("MYSCOUTEE_DELEGATION_CLIENT_TOKEN")?,
        env::var("MYSCOUTEE_DELEGATION_ALLOW_INSECURE_HTTP").as_deref() == Ok("true"),
        Duration::from_secs(1),
        Duration::from_secs(3),
    )?;
    let state = Arc::new(Receiver {
        name,
        client: Arc::new(client),
        verifier: Verifier::new()?,
    });
    Ok(app.layer(middleware::from_fn_with_state(state, receive)))
}
pub fn delegated(parts: &axum::http::request::Parts) -> Option<Principal> {
    let c = parts.extensions.get::<Arc<Claims>>()?;
    let mut row = doc! {"userId":&c.sub,"email":&c.email};
    if c.account_present {
        row.insert("accountUserId", &c.account);
    }
    if c.workspace_present {
        row.insert("workspaceGroupId", &c.workspace);
    }
    Some(Principal {
        actor: AuthenticatedActor {
            user_id: c.sub.clone(),
            email: c.email.clone(),
            authorities: c.authorities.clone(),
            identity: Some(ProfileIdentityDto {
                user_id: c.sub.clone(),
                account_user_id: c.account.clone(),
                workspace_group_id: c.workspace.clone(),
            }),
            account_credential: false,
        },
        user: Some(row),
        admin: c.authorities.iter().any(|x| x == "A"),
        operator: c.authorities.iter().any(|x| x == "O"),
        session_id: String::new(),
        provider: String::new(),
        workspace: None,
        verified: false,
    })
}
