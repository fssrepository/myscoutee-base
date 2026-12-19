use super::I18nBundleResponseDto;
use crate::common::{
    bootstrap::Error,
    transport::{Principal, Remote, bounded, endpoint},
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
