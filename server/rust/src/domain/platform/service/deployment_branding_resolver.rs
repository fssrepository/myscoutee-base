use crate::{common::bootstrap::Error, domain::platform::ResolvedDeploymentBranding};
use mongodb::{Database, bson::doc};
#[derive(serde::Deserialize)]
struct Configuration {
    branding: Option<ResolvedDeploymentBranding>,
}

pub async fn branding(db: &Database) -> Result<ResolvedDeploymentBranding, Error> {
    let mut brand = db
        .collection::<Configuration>("deploymentConfigurations")
        .find_one(doc! {"_id":"deployment-configuration"})
        .projection(doc! {"branding":1})
        .await?
        .and_then(|c| c.branding)
        .unwrap_or_default();
    brand.revision = brand.revision.max(0);
    brand.product_name = brand.product_name.trim().to_owned();
    brand.logo_url = brand.logo_url.trim().to_owned();
    Ok(brand)
}
