use super::{Links, Rendering, Variables};
use crate::common::{
    bootstrap::Error,
    transport::{Principal, Remote, bounded, endpoint},
};
use axum::{Extension, response::Response};
use serde::Deserialize;
use serde_json::json;
pub const BASE_URL: &str = "/_internal/v1/email/base-url";
pub const RENDER: &str = "/_internal/v1/email/render-text";
#[derive(Deserialize)]
struct LinksResult {
    resolved: bool,
    #[serde(rename = "baseUrl")]
    base_url: Option<String>,
}
impl Links for Remote<'_> {
    async fn base_url(&self) -> Result<Option<String>, Error> {
        let value: LinksResult = self.read(BASE_URL, "email.base-url", 16384).await?;
        if !value.resolved {
            return Err("unresolved email URL".into());
        }
        Ok(value.base_url)
    }
}
#[derive(Deserialize)]
struct RenderResult {
    resolved: bool,
    text: String,
}
impl Rendering for Remote<'_> {
    async fn render_text(&self, template: &str, variables: &Variables) -> Result<String, Error> {
        if !bounded(template, 131072)
            || variables.len() > 256
            || variables
                .iter()
                .any(|(k, v)| !bounded(k, 512) || v.as_ref().is_some_and(|s| !bounded(s, 8192)))
        {
            return Err("invalid email rendering request".into());
        }
        let result: RenderResult = self
            .post(
                RENDER,
                "email-rendering.read",
                262144,
                1048576,
                &json!({"template":template,"variables":variables}),
            )
            .await?;
        if !result.resolved {
            return Err("unresolved email template".into());
        }
        Ok(result.text)
    }
}
pub async fn links_endpoint(_: Extension<Principal>, owner: &impl Links) -> Response {
    endpoint(
        owner
            .base_url()
            .await
            .map(|s| json!({"resolved":true,"baseUrl":s})),
        "EMAIL_LINKS_UNAVAILABLE",
    )
}
