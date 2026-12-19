use mongodb::bson::DateTime;
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDeletion {
    #[serde(rename = "_id")]
    pub id: String,
    pub base_group_id: Option<String>,
    pub key: String,
    pub created_at: DateTime,
    pub next_attempt_at: Option<DateTime>,
    pub attempts: i32,
    pub claim: Option<String>,
    pub last_error: Option<String>,
    pub status: String,
    pub retry_task_id: Option<String>,
    pub retry_job_started_at_iso: Option<String>,
}
impl MediaDeletion {
    pub const COLLECTION: &'static str = "mediaDeletions";
}
