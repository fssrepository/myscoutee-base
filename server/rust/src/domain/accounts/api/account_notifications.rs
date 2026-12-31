use crate::common::bootstrap::Error;
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Device {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub device_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub token: String,
    pub enabled: bool,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Recipient {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub account_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub workspace_group_id: String,
    pub has_delivery_location: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub devices: Vec<Device>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub blocked_user_ids: Vec<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RoleRecipient {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub email: String,
    pub operator: bool,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Sender {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub avatar_url: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TokenCleanup {
    pub removed_tokens: i32,
    pub changed_users: i32,
}

pub trait AccountNotifications: Sync {
    fn recipients(
        &self,
        profile_ids: &[String],
    ) -> impl Future<Output = Result<Vec<Recipient>, Error>> + Send;
    fn senders(
        &self,
        profile_ids: &[String],
    ) -> impl Future<Output = Result<Vec<Sender>, Error>> + Send;
    fn role_recipients(
        &self,
        emails: &[String],
    ) -> impl Future<Output = Result<Vec<RoleRecipient>, Error>> + Send;
    fn notification_account_id(
        &self,
        profile_id: &str,
    ) -> impl Future<Output = Result<String, Error>> + Send;
    fn muted(&self, account_id: &str) -> impl Future<Output = Result<bool, Error>> + Send;
    fn set_muted(
        &self,
        account_id: &str,
        muted: bool,
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn increment_unread_counter(
        &self,
        account_id: &str,
        delta: i32,
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn remove_invalid_push_tokens(
        &self,
        account_ids: &[String],
        invalid_tokens: &std::collections::HashSet<String>,
    ) -> impl Future<Output = Result<Option<TokenCleanup>, Error>> + Send;
}
