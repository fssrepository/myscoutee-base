impl AccountPurgeJob {
    pub const COLLECTION: &'static str = "accountPurgeJobs";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AccountPurgeJob {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub base_group_id: String,
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(
        skip_serializing_if = "String::is_empty",
        deserialize_with = "crate::common::null_default"
    )]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub stage: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owned_event_ids: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owned_asset_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub next_retry_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub locked_until_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub started_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub completed_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_error: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
}
