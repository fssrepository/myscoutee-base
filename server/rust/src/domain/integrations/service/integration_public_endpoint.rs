use super::mcp_authorization::redirect_uri;
use crate::common::bootstrap::{Error, env_or};
use mongodb::{
    Database,
    bson::{Document, doc},
};
use url::Url;

pub struct Endpoint {
    pub base_url: String,
    pub origin: String,
}
impl Endpoint {
    pub fn resource(&self) -> String {
        format!("{}/mcp/private", self.origin)
    }
}

pub async fn resolve_endpoint(db: &Database) -> Result<Endpoint, Error> {
    let row = db
        .collection::<Document>("deploymentConfigurations")
        .find_one(doc! {"_id":"deployment-configuration"})
        .projection(doc! {"integration.publicBaseUrl":1})
        .await?
        .unwrap_or_default();
    let fallback = env_or(
        "INTEGRATION_PUBLIC_BASE_URL",
        if env_or("SPRING_PROFILES_ACTIVE", "dev") == "prod" {
            "https://localhost/api/integrations/v1"
        } else {
            "http://localhost/api/integrations/v1"
        },
    );
    let base = row
        .get_document("integration")
        .ok()
        .and_then(|d| d.get_str("publicBaseUrl").ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback.trim())
        .trim_end_matches('/');
    if !redirect_uri(base) {
        return Err("invalid integration endpoint".into());
    }
    let url = Url::parse(base)?;
    Ok(Endpoint {
        base_url: base.into(),
        origin: url.origin().ascii_serialization(),
    })
}
