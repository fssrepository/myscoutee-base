use crate::common::bootstrap::Error;
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Change {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub context: String,
    pub delta: i32,
}

pub trait ChatCounters: Sync {
    fn increment(&self, changes: &[Change]) -> impl Future<Output = Result<(), Error>> + Send;
}
