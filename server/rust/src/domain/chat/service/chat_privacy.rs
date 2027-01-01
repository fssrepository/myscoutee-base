use crate::{
    common::{bootstrap::Error, iso},
    domain::{
        chat::{Chat, ChatMessage, mapper::chat_message::{preview_subject, summary}, repository::queries},
        media::{ObjectStore, Storage},
    },
};
use mongodb::{
    Database,
    bson::{Document, doc},
};
use serde_json::Value;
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
        .distinct("id", doc! {"$or":[{"ownerUserId":user},{"memberIds":user}]})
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
                doc! {"id":&id},
                doc! {"$set":{"lastMessageId":page.first().map(|m| &m.id),"lastMessage":text,"lastSenderId":sender,
                    "lastSubjectUserId":page.first().and_then(preview_subject)}},
            )
            .await?;
    }
    Ok(())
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
        if a.r#type.trim().eq_ignore_ascii_case("poll") && remove_votes(&mut a.description, user) {
            changed = true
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

fn remove_votes(description: &mut String, user: &str) -> bool {
    if !description.contains(user) {
        return false;
    }
    let Ok(mut poll) = serde_json::from_str::<Value>(description) else {
        return false;
    };
    let Some(options) = poll.get_mut("options").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for option in options {
        let Some(votes) = option.get_mut("votes").and_then(Value::as_array_mut) else {
            continue;
        };
        let n = votes.len();
        votes.retain(|v| v["userId"].as_str().map(str::trim) != Some(user));
        changed |= n != votes.len();
    }
    if changed {
        *description = poll.to_string();
    }
    changed
}
