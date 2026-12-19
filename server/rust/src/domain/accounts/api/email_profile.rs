#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EmailProfile {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub workspace_group_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub profile_status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub email: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub city: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub partition_key: String,
    pub completion: Option<i32>,
    pub activities: Option<ActivityCounts>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub devices: Vec<EmailDevice>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ActivityCounts {
    pub events: Option<i32>,
    pub hosting: Option<i32>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EmailDevice {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_seen_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_registered_at_iso: String,
    pub notifications_enabled: Option<bool>,
    pub has_push_token: bool,
}
