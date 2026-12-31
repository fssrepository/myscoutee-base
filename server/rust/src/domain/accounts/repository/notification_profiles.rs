use crate::domain::accounts::{Device, PushDestination, Recipient, RoleRecipient};
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
};

pub fn recipient(u: &Document) -> Recipient {
    fn field<'a>(u: &'a Document, key: &str) -> &'a str {
        u.get_str(key).unwrap_or_default().trim()
    }
    let located = u.get_document("locationCoordinates").is_ok_and(|location| {
        ["latitude", "longitude"]
            .iter()
            .all(|key| match location.get(*key) {
                Some(Bson::Double(n)) => n.is_finite(),
                Some(Bson::Int32(_) | Bson::Int64(_)) => true,
                _ => false,
            })
    });
    let devices = u
        .get_array("devices")
        .into_iter()
        .flatten()
        .filter_map(Bson::as_document)
        .filter_map(|d| {
            let target =
                PushDestination::new(field(d, "firebaseToken"), field(d, "huaweiToken")).ok()?;
            Some(Device {
                device_id: field(d, "deviceId").to_owned(),
                token: target.delivery_address(field(d, "platform")),
                enabled: d.get_bool("notificationsEnabled") == Ok(true),
            })
        })
        .collect();
    Recipient {
        user_id: field(u, "userId").to_owned(),
        account_user_id: field(u, "accountUserId").to_owned(),
        workspace_group_id: field(u, "workspaceGroupId").to_owned(),
        has_delivery_location: located,
        blocked_user_ids: crate::domain::accounts::profile_strings(u, "blockedUserIds"),
        devices,
    }
}

pub async fn recipients(db: &Database, ids: &[String]) -> mongodb::error::Result<Vec<Recipient>> {
    let mut rows = Vec::new();
    if ids.is_empty() {
        return Ok(rows);
    }
    let mut cursor=db.collection::<Document>("users").find(doc!{"userId":{"$in":ids}})
 .projection(doc!{"userId":1,"accountUserId":1,"workspaceGroupId":1,"devices":1,"locationCoordinates":1,"blockedUserIds":1}).await?;
    while let Some(u) = cursor.try_next().await? {
        rows.push(recipient(&u));
    }
    Ok(rows)
}

pub async fn role_recipients(
    db: &Database,
    emails: &[String],
) -> mongodb::error::Result<Vec<RoleRecipient>> {
    let mut recipients = Vec::new();
    if emails.is_empty() {
        return Ok(recipients);
    }
    let mut rows = db
        .collection::<Document>("users")
        .find(doc! {"email":{"$in":emails},"status":{"$ne":"D"}})
        .projection(doc! {"userId":1,"email":1,"operator":1,"workspaceGroupId":1})
        .await?;
    while let Some(row) = rows.try_next().await? {
        let id = row.get_str("userId").unwrap_or_default();
        if id.is_empty()
            || !row
                .get_str("workspaceGroupId")
                .unwrap_or_default()
                .trim()
                .is_empty()
        {
            continue;
        }
        recipients.push(RoleRecipient {
            user_id: id.into(),
            email: row.get_str("email").unwrap_or_default().into(),
            operator: row.get_bool("operator").unwrap_or(false),
        });
    }
    Ok(recipients)
}

use crate::{common::first_non_blank, domain::accounts::Sender};

pub async fn senders(db: &Database, ids: &[String]) -> mongodb::error::Result<Vec<Sender>> {
    let mut result = Vec::new();
    if ids.is_empty() {
        return Ok(result);
    }
    let mut rows = db
        .collection::<Document>("users")
        .find(doc! {"userId":{"$in":ids}})
        .projection(doc! {"userId":1,"name":1,"images":1})
        .await?;
    while let Some(row) = rows.try_next().await? {
        let avatar = row
            .get_array("images")
            .ok()
            .and_then(|a| first_non_blank(a.iter().filter_map(|v| v.as_str())));
        result.push(Sender {
            user_id: row.get_str("userId").unwrap_or_default().into(),
            name: row.get_str("name").unwrap_or_default().into(),
            avatar_url: avatar.unwrap_or_default().into(),
        });
    }
    Ok(result)
}
pub async fn muted(db: &Database, id: &str) -> mongodb::error::Result<bool> {
    let row = db
        .collection::<Document>("users")
        .find_one(doc! {"userId":id})
        .projection(doc! {"notificationPreferences.muted":1})
        .await?;
    Ok(row
        .as_ref()
        .and_then(|d| d.get_document("notificationPreferences").ok())
        .is_some_and(|p| p.get_bool("muted") == Ok(true)))
}
pub async fn set_muted(db: &Database, id: &str, value: bool) -> mongodb::error::Result<()> {
    db.collection::<Document>("users")
        .update_one(
            doc! {"userId":id},
            doc! {"$set":{"notificationPreferences.muted":value}},
        )
        .await?;
    Ok(())
}
pub async fn increment_unread_counter(
    db: &Database,
    id: &str,
    delta: i32,
) -> mongodb::error::Result<()> {
    increment_in_session(db, id, delta, None).await
}

pub(crate) async fn increment_in_session(
    db: &Database,
    id: &str,
    delta: i32,
    session: Option<&mut mongodb::ClientSession>,
) -> mongodb::error::Result<()> {
    if delta != 0 {
        let users = db.collection::<Document>("users");
        let update = users.update_one(
            doc! {"userId":id},
            doc! {"$inc":{"activities.notifications":delta}},
        );
        if let Some(tx) = session {
            update.session(tx).await?;
        } else {
            update.await?;
        }
    }
    Ok(())
}
