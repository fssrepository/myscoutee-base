use super::{Cache, I18nBundleResponseDto};
use crate::common::{
    bootstrap::Error,
    transport::{Binding, Mode, Principal, Remote, bounded, endpoint},
};
use axum::{
    Extension, Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
pub const PATH: &str = "/_internal/v1/localization/bundle";
pub async fn bundle(
    remote: &Remote<'_>,
    lang: &str,
    accept: &str,
    version: &str,
) -> Result<I18nBundleResponseDto, Error> {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("lang", lang)
        .append_pair("acceptLanguage", accept)
        .append_pair("version", version)
        .finish();
    let raw: serde_json::Value = remote
        .read(&format!("{PATH}?{query}"), "localization.bundle", 2 << 20)
        .await?;
    if !raw["lang"].is_string() || !raw["version"].is_string() {
        return Err("invalid translation bundle".into());
    }
    Ok(serde_json::from_value(raw)?)
}
pub fn bundle_endpoint(
    _: Extension<Principal>,
    lang: &str,
    accept: &str,
    version: &str,
    owner: impl FnOnce(&str, &str, &str) -> Result<I18nBundleResponseDto, Error>,
) -> Response {
    if !bounded(lang, 32) || !bounded(accept, 512) || !bounded(version, 128) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"code":"INVALID_REQUEST"})),
        )
            .into_response();
    }
    endpoint(owner(lang, accept, version), "LOCALIZATION_UNAVAILABLE")
}

const LOCALIZATION: Binding = Binding {
    name: "localization",
    credential: "READ_TOKEN",
};
pub fn caches() -> Result<[Cache; 2], Error> {
    let client = LOCALIZATION.client()?;
    Ok([
        Cache::consumer(client.clone(), false),
        Cache::consumer(client, true),
    ])
}

#[derive(serde::Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Query {
    lang: String,
    accept_language: String,
    version: String,
}
async fn serve(
    axum::extract::State(labels): axum::extract::State<[Cache; 2]>,
    principal: Extension<Principal>,
    axum::extract::Query(q): axum::extract::Query<Query>,
) -> Response {
    let catalog = labels[usize::from(matches!(principal.mode, Mode::Demo))].snapshot();
    bundle_endpoint(
        principal,
        &q.lang,
        &q.accept_language,
        &q.version,
        |lang, accept, version| {
            let b = catalog.bundle(lang, accept, version);
            Ok(I18nBundleResponseDto {
                lang: b.lang.into(),
                version: b.version.into(),
                data: b
                    .data
                    .map(|d| d.iter().map(|(k, v)| (k.clone(), v.clone())).collect()),
            })
        },
    )
}
pub fn routes(labels: [Cache; 2]) -> Result<axum::Router, Error> {
    LOCALIZATION.protect(
        axum::Router::new()
            .route(PATH, axum::routing::get(serve))
            .with_state(labels),
    )
}
