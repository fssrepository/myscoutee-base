use super::{
    profile_status,
    profile_status_work::{StatusObserver, deliver_status},
};
use crate::{
    common::{iso, redis::Client},
    domain::{
        accounts::UserSessionAction,
        administration::{AdminTelemetryEvent, service::admin_telemetry},
        notifications::service::adjust_pending_count,
    },
};
use mongodb::{
    Database,
    bson::{Bson, Document, doc, oid::ObjectId},
    error::Result,
};
use time::OffsetDateTime;
use uuid::Uuid;

pub(super) async fn record_session_action(
    db: &Database,
    profile: &str,
    action: &str,
    metadata: &str,
    now: &str,
) -> Result<()> {
    let profile = profile.trim();
    if profile.is_empty() {
        return Ok(());
    }
    db.collection::<UserSessionAction>(UserSessionAction::COLLECTION)
        .insert_one(UserSessionAction {
            id: ObjectId::new().to_hex(),
            sync_key: Uuid::new_v4().to_string(),
            user_id: profile.into(),
            action: action.trim().into(),
            metadata: metadata.trim().into(),
            created_date: now.into(),
            created_user: profile.into(),
            updated_date: now.into(),
            updated_user: profile.into(),
        })
        .await?;
    Ok(())
}

pub async fn schedule_deletion(
    db: &Database,
    redis: &Client,
    demo: bool,
    id: &str,
    source: &str,
    observer: Option<StatusObserver>,
) -> Result<bool> {
    let id = id.trim();
    if id.is_empty() {
        return Ok(false);
    }
    let users = db.collection::<Document>("users");
    for _ in 0..5 {
        let Some(current) = users.find_one(doc! {"userId":id}).await? else {
            return Ok(false);
        };
        let previous = profile_status(
            current.get_str("status").unwrap_or("").trim(),
            current.get_str("profileStatus").unwrap_or("").trim(),
        );
        let mut fields = doc! {"status":"D","profileStatus":"deleted","deletedAtIso":iso(OffsetDateTime::now_utc()),"accountPurgePendingCounterTracked":true,"profileStatusWork":Uuid::new_v4().to_string()};
        if previous != "deleted" {
            fields.insert("previousProfileStatus", previous);
        }
        let get = |key: &str| current.get(key).cloned().unwrap_or(Bson::Null);
        // Only the writer that changes the tracked flag can increment the pending count.
        let Some(mut before) = users
            .find_one_and_update(
                doc! {"_id":get("_id"),"status":get("status"),"profileStatus":get("profileStatus")},
                doc! {"$set":&fields},
            )
            .await?
        else {
            continue;
        };
        let tracked = before
            .get_bool("accountPurgePendingCounterTracked")
            .unwrap_or_default();
        before.extend(fields);
        deliver_status(db, demo, &before, observer.as_ref()).await;
        if !tracked {
            adjust_pending_count(db, None, "account-purge", 1, "admin.jobs.table.affected").await?
        }
        let source = if source.trim().is_empty() {
            "status:D"
        } else {
            source
        };
        record_session_action(db, id, "delete", source, &iso(OffsetDateTime::now_utc())).await?;
        admin_telemetry::record(
            redis,
            demo,
            None,
            AdminTelemetryEvent {
                event_key: "profile.deleted".into(),
                domain: "profiles".into(),
                actor_user_id: id.into(),
                entity_id: id.into(),
                ..Default::default()
            },
        )
        .await;
        return Ok(true);
    }
    Err(mongodb::error::Error::custom("Concurrent profile update"))
}
