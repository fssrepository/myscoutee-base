#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ResolvedDeploymentBranding {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub product_name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub logo_url: String,
    pub revision: i64,
}
