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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    #[tokio::test]
    async fn recipient_selection_skips_mixed_tokens_and_requires_finite_coordinates() {
        let user = doc! {
            "userId":"owner", "accountUserId":"account", "workspaceGroupId":"workspace",
            "locationCoordinates":{"latitude":1_i32,"longitude":2_i64},
            "blockedUserIds":[false, "blocked"],
            "devices":[false, {"firebaseToken":"f","huaweiToken":"h"},
                {"deviceId":" d ","firebaseToken":" valid ","platform":" ios-native ","notificationsEnabled":true},
                {"huaweiToken":"two","notificationsEnabled":"true"}]
        };
        let mongo = Mongo::new(vec![cursor("users", vec![user, doc!{}])]).await;
        let result = recipients(&mongo.db, &["owner".into()]).await.unwrap();
        assert_eq!(result.len(), 2);
        let row = &result[0];
        assert_eq!(row.account_user_id, "account");
        assert_eq!(row.workspace_group_id, "workspace");
        assert_eq!(row.blocked_user_ids, ["blocked"]);
        assert!(row.has_delivery_location);
        assert_eq!(row.devices.len(), 2);
        assert_eq!(row.devices[0].device_id, "d");
        assert_eq!(row.devices[0].token, "ios:valid");
        assert!(row.devices[0].enabled);
        assert_eq!(row.devices[1].token, "hms:two");
        assert!(!row.devices[1].enabled);
        assert!(!result[1].has_delivery_location);
        assert_eq!(mongo.commands()[0].get_document("filter").unwrap(), &doc! {"userId":{"$in":["owner"]}});
        for n in [0.0, f64::INFINITY, f64::NAN] {
            let item = recipient(&doc! {"locationCoordinates":{"latitude":1,"longitude":n}});
            assert_eq!(item.has_delivery_location, n.is_finite());
        }
        assert!(!recipient(&doc! {"locationCoordinates":{"latitude":true}}).has_delivery_location);
    }

    #[tokio::test]
    async fn roles_and_senders_skip_empty_queries_and_select_the_first_nonblank_image() {
        let mongo = Mongo::new(vec![
            cursor("users", vec![doc! {"userId":"workspace","workspaceGroupId":"g"}, doc! {},
                doc! {"userId":"owner","operator":true,"email":"owner@example.org"}]),
            cursor("users", vec![doc! {"userId":"owner","name":"Ada","images":[false," "," a.jpg ","b"]}, doc! {}]),
            doc! {"ok":0,"code":9,"errmsg":"read"},
        ]).await;
        assert!(recipients(&mongo.db, &[]).await.unwrap().is_empty());
        assert!(senders(&mongo.db, &[]).await.unwrap().is_empty());
        assert!(role_recipients(&mongo.db, &[]).await.unwrap().is_empty());
        let roles = role_recipients(&mongo.db, &["owner@example.org".into()]).await.unwrap();
        assert_eq!(roles.len(), 1);
        assert_eq!(roles[0].user_id, "owner");
        assert!(roles[0].operator);
        let ids = ["owner".into()];
        let profiles = senders(&mongo.db, &ids).await.unwrap();
        assert_eq!(profiles[0].avatar_url, "a.jpg");
        assert!(profiles[1].avatar_url.is_empty());
        assert!(senders(&mongo.db, &ids).await.is_err());
        assert_eq!(mongo.commands()[0].get_document("filter").unwrap(),
            &doc! {"email":{"$in":["owner@example.org"]},"status":{"$ne":"D"}});
    }

    #[tokio::test]
    async fn notification_mute_and_unread_writes_are_scoped_to_the_owner() {
        let written = || doc! {"ok":1,"n":1,"nModified":1};
        let mongo = Mongo::new(vec![
            cursor("users", vec![]), doc! {"ok":0,"code":9,"errmsg":"read"},
            cursor("users", vec![doc! {"notificationPreferences":{"muted":true}}]),
            written(), written(), written(),
        ]).await;
        assert!(!muted(&mongo.db, "missing").await.unwrap());
        assert!(muted(&mongo.db, "failed").await.is_err());
        assert!(muted(&mongo.db, "owner").await.unwrap());
        set_muted(&mongo.db, "owner", true).await.unwrap();
        increment_unread_counter(&mongo.db, "owner", 0).await.unwrap();
        increment_unread_counter(&mongo.db, "owner", -2).await.unwrap();
        let mut session = mongo.db.client().start_session().await.unwrap();
        increment_in_session(&mongo.db, "owner", 1, Some(&mut session)).await.unwrap();
        let commands = mongo.commands();
        assert_eq!(commands.len(), 6);
        for (command, expected) in commands[3..].iter().zip([
            doc! {"$set":{"notificationPreferences.muted":true}},
            doc! {"$inc":{"activities.notifications":-2}},
            doc! {"$inc":{"activities.notifications":1}},
        ]) {
            let update = command.get_array("updates").unwrap()[0].as_document().unwrap();
            assert_eq!(update.get_document("q").unwrap(), &doc! {"userId":"owner"});
            assert_eq!(update.get_document("u").unwrap(), &expected);
        }
    }
}
