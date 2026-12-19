#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FeedCountersRecord {
    pub revision: i64,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub counts: std::collections::BTreeMap<String, Option<i64>>,
}
