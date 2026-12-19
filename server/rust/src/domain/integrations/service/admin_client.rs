use crate::domain::{
    accounts::service::count,
    chat::{ChatDirectory, Directory},
};
use futures_util::future::BoxFuture;
use mongodb::{Database, bson::Document, error::Result};
use serde_json::{Value, json};

pub type AdminStatistics = fn(Database) -> BoxFuture<'static, Result<(Value, u64, u64)>>;

pub async fn overview(
    db: &Database,
    profile: &Document,
    statistics: Option<AdminStatistics>,
) -> std::result::Result<Value, crate::common::bootstrap::Error> {
    let empty = Document::new();
    let activity = profile.get_document("activities").unwrap_or(&empty);
    let messages = activity.get_document("chat").unwrap_or(&empty);
    let version = Directory(db)
        .unread_version(profile.get_str("userId").unwrap_or_default())
        .await?;
    let mut result = json!({"attention":{"unreadMessages":count(messages,"all"),"unreadVersion":version,"failedJobs":count(activity,"adminJobs")}});
    if let Some(stats) = statistics {
        let (summary, reports, feedback) = stats(db.clone()).await?;
        let support = messages.get_document("supportCases").unwrap_or(&empty);
        let attention = &mut result["attention"];
        attention["unresolvedReports"] = reports.into();
        attention["unresolvedFeedback"] = feedback.into();
        attention["supportCases"] =
            (count(support, "pending") + count(support, "warned") + count(support, "picked"))
                .into();
        result["statistics"] = summary;
    }
    Ok(result)
}
