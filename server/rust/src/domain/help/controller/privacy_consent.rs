use crate::{
    common::mongo_id,
    domain::{
        access::access_control,
        accounts::{AccountLogin, Consent, Consents, auth::Authenticated},
        help::HelpCenterRevision,
    },
};
use axum::{
    Json, Router,
    extract::{Query, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use mongodb::bson::doc;
use serde::Deserialize;
use std::{collections::HashSet, sync::Arc};

const BAD: StatusCode = StatusCode::BAD_REQUEST;
const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
fn source(value: &str) -> &'static str {
    if value.trim() == "entry" {
        "entry"
    } else {
        "settings"
    }
}
fn present(mut c: Consent) -> Json<Consent> {
    c.source = source(&c.source).into();
    c.revision_version = Some(c.revision_version.unwrap_or(1).max(1));
    c.approved_optional_section_ids = c
        .approved_optional_section_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    c.approved_optional_section_ids.sort();
    c.approved_optional_section_ids.dedup();
    Json(c)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    user_id: String,
    revision_id: String,
    #[serde(rename = "revisionVersion")]
    _version: Option<i32>,
}

#[cfg(feature = "transport")]
use crate::{
    common::transport::Client, domain::accounts::transport::account_consents::RemoteConsents,
};

#[derive(Clone)]
enum Storage {
    Local,
    #[cfg(feature = "transport")]
    Identity(Arc<Client>),
}

async fn get_consent(
    a: Authenticated,
    axum::Extension(storage): axum::Extension<Storage>,
    Query(req): Query<Request>,
) -> Result<Response, StatusCode> {
    let user = req.user_id.trim();
    let id = req.revision_id.trim();
    if user.is_empty() || id.is_empty() {
        return Err(BAD);
    }
    let result = match storage {
        Storage::Local => Consents(&a.db)
            .for_revision_or_latest(user, id)
            .await
            .map_err(|_| STORAGE)?,
        #[cfg(feature = "transport")]
        Storage::Identity(client) => RemoteConsents(client.for_mode(a.demo))
            .for_revision_or_latest(user, id)
            .await
            .map_err(|_| STORAGE)?,
    };
    Ok(match result {
        Some(c) => present(c).into_response(),
        None => StatusCode::OK.into_response(),
    })
}
async fn save(
    a: Authenticated,
    axum::Extension(storage): axum::Extension<Storage>,
    body: Result<Json<Consent>, JsonRejection>,
) -> Result<Json<Consent>, StatusCode> {
    let req = body.map_err(|_| BAD)?.0;
    let user = req.user_id.trim();
    let id = req.revision_id.trim();
    if user.is_empty() || id.is_empty() {
        return Err(BAD);
    }
    if !a.optional
        && !access_control::allows(
            &a.db,
            "privacy.consent.submit",
            &a.principal.actor.user_id,
            user,
            user,
            &[],
        )
        .await
        .map_err(|_| STORAGE)?
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let rev =
        a.db.collection::<HelpCenterRevision>(HelpCenterRevision::COLLECTION)
            .find_one(doc! {"_id":mongo_id::value(id)})
            .await
            .map_err(|_| STORAGE)?
            .filter(|r| r.document_type.trim().eq_ignore_ascii_case("privacy"))
            .ok_or(StatusCode::NOT_FOUND)?;
    let mut optional: HashSet<_> = rev
        .sections
        .iter()
        .filter(|s| s.optional == Some(true))
        .map(|s| s.id.trim())
        .collect();
    let approved = req
        .approved_optional_section_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && optional.remove(s))
        .map(str::to_owned)
        .collect();
    let version = rev.version.unwrap_or(1).max(1);
    let source = source(&req.source);
    let saved = match storage {
        Storage::Local => Consents(&a.db)
            .record(user, id, version, approved, source)
            .await
            .map_err(|_| STORAGE)?,
        #[cfg(feature = "transport")]
        Storage::Identity(client) => RemoteConsents(client.for_mode(a.demo))
            .record(user, id, version, approved, source)
            .await
            .map_err(|_| STORAGE)?,
    };
    Ok(present(saved))
}
pub fn routes(login: Arc<AccountLogin>) -> Router {
    consent_routes(login, Storage::Local)
}
#[cfg(feature = "transport")]
pub fn remote_routes(login: Arc<AccountLogin>, identity: Arc<Client>) -> Router {
    consent_routes(login, Storage::Identity(identity))
}
fn consent_routes(login: Arc<AccountLogin>, storage: Storage) -> Router {
    Router::new()
        .route("/privacy/consents", get(get_consent).post(save))
        .layer(axum::Extension(storage))
        .with_state(login)
}
