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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};
    use mongodb::bson::doc;

    #[tokio::test]
    async fn overview_uses_latest_incoming_unread_and_only_configured_statistics() {
        let recent = cursor("chats", vec![doc! {"dateIso":"recent"}]);
        let mongo = Mongo::new(vec![
            recent.clone(), cursor("chats", vec![]), cursor("chats", vec![doc! {"dateIso":null}]),
            recent, cursor("chats", vec![doc! {"dateIso":12}]), doc! {"ok":0,"code":13,"errmsg":"offline"},
            cursor("chats", vec![]),
        ]).await;
        let profile = doc! {"userId":"me","activities":{"adminJobs":3,"chat":{"all":9,
            "supportCases":{"pending":1,"picked":2,"warned":3,"solved":42}}}};
        assert_eq!(overview(&mongo.db, &profile, None).await.unwrap(),
                   json!({"attention":{"unreadMessages":9,"failedJobs":3,"unreadVersion":"recent"}}));
        for _ in 0..2 {
            assert_eq!(overview(&mongo.db, &doc! {"userId":"me"}, None).await.unwrap(),
                       json!({"attention":{"unreadMessages":0,"failedJobs":0,"unreadVersion":""}}));
        }
        let stats: AdminStatistics = |_| Box::pin(async {Ok((json!({"users":8}),4,5))});
        assert_eq!(overview(&mongo.db, &profile, Some(stats)).await.unwrap(),
                   json!({"attention":{"unreadMessages":9,"failedJobs":3,"unreadVersion":"recent",
                         "supportCases":6,"unresolvedReports":4,"unresolvedFeedback":5},"statistics":{"users":8}}));
        for _ in 0..2 {
            assert!(overview(&mongo.db, &profile, None).await.is_err());
        }
        let failed: AdminStatistics = |_| Box::pin(async {Err(mongodb::error::Error::custom("offline"))});
        assert!(overview(&mongo.db, &profile, Some(failed)).await.is_err());
        for command in mongo.commands() {
            assert_eq!(command.get_document("filter").unwrap(),
                       &doc! {"ownerUserId":"me","unread":{"$gt":0},"lastSenderId":{"$ne":"me"}});
            assert_eq!(command.get_document("projection").unwrap(), &doc! {"dateIso":1});
            assert_eq!(command.get_document("sort").unwrap(), &doc! {"dateIso":-1});
        }
    }
}
