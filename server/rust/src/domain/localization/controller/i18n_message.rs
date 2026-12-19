use crate::common::bootstrap::{Databases, header, is_demo};
use crate::domain::localization::Cache;
use axum::{
    Json, Router,
    extract::{Query, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Request {
    lang: String,
    version: String,
    session_kind: String,
}

async fn bundle(
    State((real, demo)): State<(Cache, Cache)>,
    headers: HeaderMap,
    Query(query): Query<Request>,
) -> Response {
    let catalog = if is_demo(&headers, &query.session_kind) {
        demo
    } else {
        real
    }
    .snapshot();
    let result = catalog.bundle(
        &query.lang,
        header(&headers, "accept-language"),
        &query.version,
    );
    ([("cache-control", "no-store")], Json(result)).into_response()
}

pub async fn caches(db: &Databases) -> mongodb::error::Result<[Cache; 2]> {
    let real = Cache::start(db.real.clone(), &db.changes).await?;
    let demo = if db.shared {
        real.clone()
    } else {
        Cache::start(db.demo.clone(), &db.demo_changes).await?
    };
    Ok([real, demo])
}

pub async fn routes_with_caches(db: &Databases) -> mongodb::error::Result<(Router, [Cache; 2])> {
    let [real, demo] = caches(db).await?;
    Ok((
        Router::new()
            .route("/i18n/bundle", get(bundle))
            .with_state((real.clone(), demo.clone())),
        [real, demo],
    ))
}
pub async fn routes(db: &Databases) -> mongodb::error::Result<Router> {
    Ok(routes_with_caches(db).await?.0)
}
