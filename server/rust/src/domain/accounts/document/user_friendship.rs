impl UserFriendship {
    pub const COLLECTION: &'static str = "userFriendships";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UserFriendship {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub left_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub right_user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub friends_since: Option<mongodb::bson::DateTime>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub first_event_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_met_at: Option<mongodb::bson::DateTime>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_event_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_event_name: String,
}
