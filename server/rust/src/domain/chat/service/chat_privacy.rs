use crate::{
    common::{bootstrap::Error, iso},
    domain::{
        chat::{Chat, ChatMessage, mapper::chat_message::{poll_votes, preview_subject, summary}, repository::queries},
        media::{ObjectStore, Storage},
    },
};
use mongodb::{
    Database,
    bson::{Document, doc},
};
use time::OffsetDateTime;

pub(super) const DELETED_SENDER: &str = "Deleted user";
pub(super) const UNAVAILABLE_QUOTE: &str = "Message unavailable";

pub async fn purge_user_chat_activity<S: ObjectStore>(
    db: &Database,
    storage: Option<&Storage<'_, S>>,
    user: &str,
) -> Result<(), Error> {
    let user = user.trim();
    if user.is_empty() {
        return Ok(());
    }
    let chats = db.collection::<Document>(Chat::COLLECTION);
    let messages = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let mut ids = chats
        .distinct("id", doc! {"$or":[{"ownerUserId":user},{"memberIds":user},
                {"lastSenderId":user},{"lastSubjectUserId":user}]})
        .await?;
    ids.extend(messages.distinct("chatId",doc!{"$or":[{"messageSenderUserIds":user},{"messageReadByUserIds":user},{"messageReactionUserIds":user},{"pollVoterUserIds":user}]}).await?);
    let now = iso(OffsetDateTime::now_utc());
    for id in crate::common::distinct_ids(ids.iter().filter_map(|b| b.as_str())) {
        purge_messages(db, storage, &id, user, &now).await?;
        chats
            .update_many(
                doc! {"id":&id,"memberIds":user},
                doc! {"$pull":{"memberIds":user}},
            )
            .await?;
        chats
            .update_many(
                doc! {"id":&id,"ownerUserId":user},
                doc! {"$set":{"ownerUserId":"deleted-user"}},
            )
            .await?;
        let page = queries::message_page(db, &id, "", None, 0, 1).await?;
        let sender = page
            .first()
            .and_then(|m| m.sender_avatar.as_ref())
            .map(|a| a.id.trim())
            .unwrap_or_default();
        let text = page.first().map(summary).unwrap_or_default();
        chats
            .update_many(
                doc! {"id":&id,"archivedAtIso":null},
                doc! {"$set":{"lastMessageId":page.first().map(|m| m.id.as_str()).unwrap_or_default(),"lastMessage":text,"lastSenderId":sender,
                    "lastSubjectUserId":page.first().and_then(preview_subject)}},
            )
            .await?;
        chats
            .update_many(
                doc! {"id":&id,"archivedAtIso":{"$ne":null},
                    "$or":[{"lastSenderId":user},{"lastSubjectUserId":user}]},
                hidden_preview(),
            )
            .await?;
    }
    Ok(())
}

pub(super) fn hidden_preview() -> Document {
    doc! {"$set":{"lastMessage":UNAVAILABLE_QUOTE,"lastSenderId":""},
          "$unset":{"lastSubjectUserId":""}}
}

async fn purge_messages<S: ObjectStore>(
    db: &Database,
    storage: Option<&Storage<'_, S>>,
    id: &str,
    user: &str,
    now: &str,
) -> Result<(), Error> {
    let rows = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let mut sent = Vec::new();
    let mut after = String::new();
    loop {
        let page = queries::privacy_batch(db, id, &after).await?;
        if let Some(last) = page.last() {
            after.clone_from(&last.id);
        }
        let count = page.len();
        for mut m in page {
            if m.sender_avatar
                .as_ref()
                .is_some_and(|s| s.id.trim() == user)
            {
                sent.push(m.id.clone());
                for a in &m.attachments {
                    if matches!(
                        a.r#type.trim().to_ascii_lowercase().as_str(),
                        "voice" | "image"
                    ) {
                        if let Some(storage) = storage {
                            storage.delete(&a.url).await?;
                            storage.delete(&a.preview_url).await?;
                        }
                    }
                }
            }
            if scrub_message(&mut m, user, now) {
                m.refresh_message_search_fields();
                rows.replace_one(doc! {"_id":&m.mongo_id,"chatId":id}, &m)
                    .await?;
            }
        }
        if count < 100 {
            break;
        }
    }
    redact_replies(&rows, id, &sent).await?;
    Ok(())
}

pub(super) async fn redact_replies(
    rows: &mongodb::Collection<ChatMessage>, id: &str, sent: &[String],
) -> mongodb::error::Result<()> {
    for part in sent.chunks(4096) {
        rows.update_many(
            doc! {"chatId":id,"replyTo.id":{"$in":part.to_vec()}},
            doc! {"$set":{"replyTo.sender":DELETED_SENDER,"replyTo.text":UNAVAILABLE_QUOTE},
                "$unset":{"replyTo.senderId":"","replyTo.subjectUserId":""}},
        )
        .await?;
    }
    Ok(())
}

fn scrub_message(m: &mut ChatMessage, user: &str, now: &str) -> bool {
    let mut changed = false;
    if let Some(avatar) = m.sender_avatar.as_mut().filter(|a| a.id.trim() == user) {
        m.sender = DELETED_SENDER.into();
        avatar.initials = "DU".into();
        avatar.gender = "deleted".into();
        m.text.clear();
        m.attachments.clear();
        m.read_by.clear();
        m.reactions.clear();
        m.edited_at_iso.clear();
        m.previous_text.clear();
        m.pinned_at_iso.clear();
        m.pinned_by_user_id.clear();
        if m.deleted_at_iso.trim().is_empty() {
            m.deleted_at_iso = now.into();
            m.deleted_by_user_id = user.into();
        }
        m.deleted_by_name = DELETED_SENDER.into();
        changed = true;
    }
    let readers = m.read_by.len();
    let reactions = m.reactions.len();
    m.read_by.retain(|r| r.id.trim() != user);
    m.reactions.retain(|r| r.user_id.trim() != user);
    for a in &mut m.attachments {
        if !a.r#type.trim().eq_ignore_ascii_case("poll") {
            continue;
        }
        let visible = poll_votes(a, |id| id == user, |_, _| false);
        if visible != a.description.trim() {
            a.description = visible;
            changed = true;
        }
    }
    if m.pinned_by_user_id.trim() == user {
        m.pinned_at_iso.clear();
        m.pinned_by_user_id.clear();
        changed = true;
    }
    if m.deleted_by_user_id.trim() == user {
        m.deleted_by_name = DELETED_SENDER.into();
        changed = true;
    }
    changed || m.read_by.len() != readers || m.reactions.len() != reactions
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::{update, updated};
    use crate::{
        domain::media::{DeleteFailure, StoredMediaObject},
        mongo_test::{Mongo, cursor},
    };
    use serde_json::json;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Files(Mutex<Vec<String>>);

    impl ObjectStore for Files {
        async fn put(&self, _: &str, _: &str, _: &[u8]) -> Result<(), Error> { panic!("unexpected upload") }
        async fn get(&self, _: &str) -> Result<Option<StoredMediaObject>, Error> { panic!("unexpected download") }
        async fn delete_batch(&self, _: &[String]) -> Result<Vec<DeleteFailure>, Error> { panic!("unexpected batch") }
        async fn delete(&self, key: &str) -> Result<(), Error> {
            self.0.lock().unwrap().push(key.to_owned());
            if key == "failure" { return Err("unavailable".into()); }
            Ok(())
        }
    }

    fn failure() -> Document {
        doc! {"ok":0,"code":8,"errmsg":"offline"}
    }

    fn mine() -> Document {
        doc! {"_id":"key","id":"m","chatId":"room","senderAvatar":{"id":" me "},
              "previousText":[{"text":"private"}],"text":"secret","messageAttachmentKeys":["old"],
              "attachments":[{"type":" voice ","url":"file","previewUrl":"thumb"},{"type":"link","url":"other"}]}
    }

    #[tokio::test]
    async fn deduplicates_rooms_and_never_replaces_archive_previews_with_later_messages() {
        let empty = || cursor("chatMessages", vec![]);
        let mut replies = vec![
            doc! {"ok":1,"values":["room","",null]},
            doc! {"ok":1,"values":["room","empty"]},
        ];
        for latest in [vec![doc! {"id":"m","text":"hello","senderAvatar":{"id":" p "}}], vec![]] {
            replies.extend([empty(), updated(), updated(), cursor("chatMessages", latest), updated(), updated()]);
        }
        let mongo = Mongo::new(replies.clone()).await;
        purge_user_chat_activity::<Files>(&mongo.db, None, "  ").await.unwrap();
        purge_user_chat_activity::<Files>(&mongo.db, None, " me ").await.unwrap();
        let commands = mongo.commands();
        assert_eq!(commands.len(), replies.len());
        for (start, id, message, sender) in [(2, "room", "m", "p"), (8, "empty", "", "")] {
            assert_eq!(commands[start].get_document("filter").unwrap().get_str("chatId").unwrap(), id);
            assert_eq!(update(&commands[start + 1]).get_document("u").unwrap(), &doc! {"$pull":{"memberIds":"me"}});
            assert_eq!(update(&commands[start + 2]).get_document("u").unwrap(), &doc! {"$set":{"ownerUserId":"deleted-user"}});
            let active = update(&commands[start + 4]);
            assert_eq!(active.get_document("q").unwrap(), &doc! {"id":id,"archivedAtIso":null});
            let fields = active.get_document("u").unwrap().get_document("$set").unwrap();
            assert_eq!(fields.get_str("lastSenderId").unwrap(), sender);
            assert_eq!(fields.get_str("lastMessageId").unwrap(), message);
            let archive = update(&commands[start + 5]);
            assert_eq!(archive.get_document("q").unwrap(), &doc! {"id":id,"archivedAtIso":{"$ne":null},
                "$or":[{"lastSenderId":"me"},{"lastSubjectUserId":"me"}]});
            assert_eq!(archive.get_document("u").unwrap(), &doc! {"$set":{"lastMessage":"Message unavailable",
                "lastSenderId":""},"$unset":{"lastSubjectUserId":""}});
        }
        for i in 0..8 {
            let mut steps = replies[..i].to_vec();
            steps.push(failure());
            let db = Mongo::new(steps).await;
            assert!(purge_user_chat_activity::<Files>(&db.db, None, "me").await.is_err());
            assert_eq!(db.commands().len(), i + 1);
        }
    }

    #[tokio::test]
    async fn deletes_media_and_prior_versions_then_redacts_quotes_in_the_same_room() {
        let files = Files::default();
        let storage = Storage { store: &files, demo: false, operator: false };
        let mut page = vec![doc! {"id":"a"}; 99];
        page.push(mine());
        let mongo = Mongo::new(vec![
            cursor("chatMessages", page), updated(), cursor("chatMessages", vec![]), updated(),
        ]).await;
        purge_messages(&mongo.db, Some(&storage), "room", "me", "now").await.unwrap();
        assert_eq!(*files.0.lock().unwrap(), ["file", "thumb"]);
        let commands = mongo.commands();
        let change = update(&commands[1]);
        assert_eq!(change.get_document("q").unwrap(), &doc! {"_id":"key","chatId":"room"});
        let row = change.get_document("u").unwrap();
        assert_eq!(row.get_str("sender").unwrap(), DELETED_SENDER);
        assert_eq!(row.get_str("deletedAtIso").unwrap(), "now");
        assert_eq!(row.get_str("deletedByUserId").unwrap(), "me");
        assert_eq!(row.get_str("text").unwrap(), "");
        assert!(!row.contains_key("previousText"));
        assert!(row.get_array("messageAttachmentKeys").unwrap().is_empty());
        assert_eq!(commands[2].get_document("filter").unwrap(), &doc! {"chatId":"room","id":{"$gt":"m"}});
        assert_eq!(update(&commands[3]).get_document("q").unwrap(), &doc! {"chatId":"room","replyTo.id":{"$in":["m"]}});
    }

    #[tokio::test]
    async fn media_and_storage_errors_stop_before_subsequent_writes() {
        let files = Files::default();
        let storage = Storage { store: &files, demo: false, operator: false };
        for (url, thumb) in [("failure", "thumb"), ("ok", "failure")] {
            let mut msg = mine();
            msg.insert("attachments", vec![doc! {"type":"IMAGE","url":url,"previewUrl":thumb}]);
            let mongo = Mongo::new(vec![cursor("chatMessages", vec![msg])]).await;
            assert!(purge_messages(&mongo.db, Some(&storage), "room", "me", "now").await.is_err());
            assert_eq!(mongo.commands().len(), 1);
        }
        for steps in [vec![failure()], vec![updated(), failure()]] {
            let mut replies = vec![cursor("chatMessages", vec![mine()])];
            replies.extend(steps);
            let mongo = Mongo::new(replies.clone()).await;
            assert!(purge_messages::<Files>(&mongo.db, None, "room", "me", "now").await.is_err());
            assert_eq!(mongo.commands().len(), replies.len());
        }
    }

    #[test]
    fn removes_escaped_voter_ids_without_touching_other_votes() {
        let raw = r#"{"options":[{"votes":[{"userId":"\u006de","initials":"private"},{"userId":"peer"}]}]}"#;
        assert!(!raw.contains("me"));
        let mut message: ChatMessage = serde_json::from_value(json!({
            "attachments":[{"type":"poll","description":raw}]
        })).unwrap();
        assert!(scrub_message(&mut message, "me", "now"));
        message.refresh_message_search_fields();
        assert_eq!(message.poll_voter_user_ids, ["peer"]);
        assert!(!message.attachments[0].description.contains("private"));
        assert!(!scrub_message(&mut message, "me", "again"));
    }

    #[test]
    fn keeps_earlier_deletions_and_removes_only_the_departing_members_activity() {
        let poll = json!({"options":[null,{},{"votes":[]},{"votes":[{"userId":" me "},{"userId":"p"}]}]});
        let mut message: ChatMessage = serde_json::from_value(json!({
            "text":"keep","readBy":[{"id":"me"},{"id":"p"}],"reactions":[{"userId":"me"},{"userId":"p"}],
            "pinnedByUserId":" me ","pinnedAtIso":"before","deletedByUserId":"me",
            "attachments":[{"type":" POLL ","description":poll.to_string()},{"type":"link"}]
        })).unwrap();
        assert!(scrub_message(&mut message, "me", "now"));
        message.refresh_message_search_fields();
        assert_eq!(message.text, "keep");
        assert_eq!(message.message_read_by_user_ids, ["p"]);
        assert_eq!(message.message_reaction_user_ids, ["p"]);
        assert_eq!(message.poll_voter_user_ids, ["p"]);
        assert_eq!(message.deleted_by_name, DELETED_SENDER);
        assert!(message.pinned_at_iso.is_empty() && message.pinned_by_user_id.is_empty());
        message.deleted_by_user_id.clear();
        assert!(!scrub_message(&mut message, "me", "again"));
        for raw in ["{}", "bad-me", r#"{"note":"me"}"#, r#"{"note":"me","options":[]}"#] {
            let mut other: ChatMessage = serde_json::from_value(json!({
                "attachments":[{"type":"poll","description":raw}]
            })).unwrap();
            assert!(!scrub_message(&mut other, "me", "now"));
            assert_eq!(other.attachments[0].description, raw);
        }
        for data in [json!({"readBy":[{"id":"me"}]}), json!({"reactions":[{"userId":"me"}]})] {
            let mut m = serde_json::from_value(data).unwrap();
            assert!(scrub_message(&mut m, "me", "now"));
            assert!(!scrub_message(&mut m, "me", "now"));
        }
        let mut deleted: ChatMessage = serde_json::from_value(json!({
            "senderAvatar":{"id":"me"},"deletedAtIso":"earlier","deletedByUserId":"admin"
        })).unwrap();
        assert!(scrub_message(&mut deleted, "me", "now"));
        assert_eq!(deleted.deleted_at_iso, "earlier");
        assert_eq!(deleted.deleted_by_user_id, "admin");
    }
}
