pub fn message_initials(s: &str) -> String {
    let mut parts = s.split_whitespace();
    let Some(first) = parts.next() else {
        return "CH".into();
    };
    if let Some(last) = parts.next_back() {
        first
            .chars()
            .take(1)
            .chain(last.chars().take(1))
            .flat_map(char::to_uppercase)
            .collect()
    } else {
        first.chars().take(2).flat_map(char::to_uppercase).collect()
    }
}

use super::chat::{blocked, nullable, text};
use crate::domain::{
    accounts::profile_strings,
    chat::{ChatMessage, ChatMessageAttachmentRecord},
};
use mongodb::bson::Document;
use serde_json::{Value, json};
use std::collections::HashMap;

pub fn gender(value: &str) -> &'static str {
    match value.trim().to_ascii_lowercase().as_str() {
        "deleted" => "deleted",
        "system" => "system",
        s if s.starts_with(['f', 'w']) => "woman",
        _ => "man",
    }
}
fn missing(u: Option<&Document>, id: &str) -> bool {
    !id.is_empty()
        && u.is_none_or(|u| {
            text(u, "status").eq_ignore_ascii_case("D")
                || text(u, "profileStatus").eq_ignore_ascii_case("deleted")
        })
}

pub fn avatar(id: &str, initials: &str, kind: &str, u: Option<&Document>) -> Value {
    let id = id.trim();
    let (initials, gender) = if missing(u, id) {
        ("DU", "deleted")
    } else {
        (initials.trim(), gender(kind))
    };
    let image = if gender == "deleted" {
        String::new()
    } else {
        u.and_then(|v| profile_strings(v, "images").into_iter().next())
            .unwrap_or_default()
    };
    json!({"id":id,"initials":initials,"gender":gender,"imageUrl":image})
}

fn poll_votes(
    a: &ChatMessageAttachmentRecord,
    mut visit: impl FnMut(&str, &mut Value) -> bool,
) -> String {
    let raw = a.description.trim();
    if !a.r#type.trim().eq_ignore_ascii_case("poll") {
        return raw.to_owned();
    }
    let Ok(mut poll) = serde_json::from_str::<Value>(raw) else {
        return raw.to_owned();
    };
    let mut changed = false;
    for opt in poll
        .get_mut("options")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        for vote in opt
            .get_mut("votes")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let id = match &vote["userId"] {
                Value::Null => continue,
                Value::String(s) => s.trim().to_owned(),
                v => v.to_string(),
            };
            if !id.is_empty() {
                changed |= visit(&id, vote)
            }
        }
    }
    if changed {
        poll.to_string()
    } else {
        raw.to_owned()
    }
}
pub fn profile_ids(messages: &[ChatMessage]) -> Vec<String> {
    let mut ids = Vec::new();
    for m in messages {
        for id in [&m.subject_user_id, &m.pinned_by_user_id, &m.deleted_by_user_id] {
            ids.extend(nullable(id).map(str::to_owned));
        }
        if let Some(reply) = &m.reply_to {
            ids.extend(nullable(&reply.subject_user_id).map(str::to_owned));
            ids.extend(nullable(&reply.sender_id).map(str::to_owned));
        }
        if let Some(a) = &m.sender_avatar {
            ids.push(a.id.clone())
        }
        ids.extend(m.read_by.iter().map(|r| r.id.clone()));
        ids.extend(m.reactions.iter().map(|r| r.user_id.clone()));
        for a in &m.attachments {
            ids.extend(nullable(&a.owner_user_id).map(str::to_owned));
            poll_votes(a, |id, _| {
                ids.push(id.to_owned());
                false
            });
        }
    }
    ids
}
fn attachment(a: &ChatMessageAttachmentRecord, profiles: &HashMap<String, Document>) -> Value {
    let description = poll_votes(a, |id, v| {
        if !missing(profiles.get(id), id) {
            return false;
        }
        if v["name"] == "Deleted user"
            && v["initials"] == "DU"
            && v["gender"] == "deleted"
            && v["imageUrl"] == ""
        {
            return false;
        }
        v["name"] = "Deleted user".into();
        v["initials"] = "DU".into();
        v["gender"] = "deleted".into();
        v["imageUrl"] = "".into();
        true
    });
    json!({"id":a.id.trim(),"type":a.r#type.trim(),"title":a.title.trim(),"entityId":a.entity_id.trim(),"assetType":a.asset_type.trim(),"ownerUserId":a.owner_user_id.trim(),
 "status":if a.status.trim()=="unavailable"{"unavailable"}else{"available"},"unavailableReason":a.unavailable_reason.trim(),"subtitle":a.subtitle.trim(),"description":description,
 "url":a.url.trim(),"previewUrl":a.preview_url.trim(),"mimeType":a.mime_type.trim(),"sizeBytes":a.size_bytes})
}

fn hidden(id: &str, user: Option<&Document>, viewer: Option<&Document>) -> bool {
    viewer.zip(user).is_some_and(|(viewer, user)| {
        id != text(viewer, "userId") && (blocked(viewer, user) || blocked(user, viewer))
    })
}

fn shared(id: &str, viewer: Option<&Document>, members: &[String]) -> bool {
    members.iter().any(|member| member == id)
        && viewer.is_some_and(|u| members.iter().any(|member| member == text(u, "userId")))
}

pub(in crate::domain::chat) fn notice_text(
    action: &str, subject: &str, user: Option<&Document>, viewer: Option<&Document>, members: &[String],
) -> String {
    let subject = subject.trim();
    if subject.is_empty() {
        return action.to_owned();
    }
    let name = user.filter(|_| !missing(user, subject) && (!hidden(subject, user, viewer) || shared(subject, viewer, members)))
        .and_then(|u| nullable(text(u, "name"))).unwrap_or("A member");
    format!("{name} {}", action.trim())
}

pub fn message(
    m: &ChatMessage,
    viewer: &str,
    profiles: &HashMap<String, Document>,
    system_text: &[(&str, &str)],
) -> Value {
    message_for_members(m, viewer, profiles, system_text, &[])
}

pub(in crate::domain::chat) fn message_for_members(
    m: &ChatMessage,
    viewer: &str,
    profiles: &HashMap<String, Document>,
    system_text: &[(&str, &str)],
    members: &[String],
) -> Value {
    let actor = profiles.get(viewer);
    let restricted = |id: &str| hidden(id.trim(), profiles.get(id.trim()), actor);
    let notice = |action: &str, subject: &str| notice_text(
        action.trim(), subject, profiles.get(subject.trim()), actor, members,
    );
    let (id, initials, kind) = m
        .sender_avatar
        .as_ref()
        .map(|a| (a.id.trim(), a.initials.as_str(), a.gender.as_str()))
        .unwrap_or(("", "CH", "man"));
    let user = profiles.get(id);
    let a = avatar(id, initials, kind, user);
    let name = if missing(user, id) {
        "Deleted user"
    } else {
        m.sender.trim()
    };
    let mut out = json!({"id":m.id.trim(),"clientId":m.client_id.trim(),"senderId":id,"senderName":name,"senderInitials":a["initials"],"senderGender":a["gender"],"senderImageUrl":a["imageUrl"],
 "text":"","sentAtIso":m.sent_at_iso.trim(),"mine":id==viewer.trim(),"readBy":[],"deletedAtIso":m.deleted_at_iso.trim(),"deletedByUserId":m.deleted_by_user_id.trim(),"deletedByName":m.deleted_by_name.trim(),
 "editedAtIso":"","pinnedAtIso":"","pinnedByUserId":"","replyTo":null,"reactions":[],"attachments":[]});
    let sender_blocked = restricted(id);
    if sender_blocked {
        out["clientId"] = "".into();
        out["senderId"] = "".into();
        if !shared(id, actor, members) {
            out["senderHidden"] = true.into();
            for key in ["senderName", "senderInitials", "senderGender", "senderImageUrl"] {
                out[key] = "".into();
            }
        }
    }
    if restricted(&m.deleted_by_user_id) {
        out["deletedByUserId"] = "".into();
        out["deletedByName"] = "".into();
    }
    if !m.deleted_at_iso.trim().is_empty() {
        return out;
    }
    out["text"] = system_text
        .iter()
        .find(|(k, _)| *k == m.id.trim())
        .map(|(_, text)| (*text).to_owned())
        .unwrap_or_else(|| notice(&m.text, &m.subject_user_id))
        .into();
    out["editedAtIso"] = m.edited_at_iso.trim().into();
    out["pinnedAtIso"] = m.pinned_at_iso.trim().into();
    if !restricted(&m.pinned_by_user_id) {
        out["pinnedByUserId"] = m.pinned_by_user_id.trim().into();
    }
    if let Some(r) = &m.reply_to
        && !r.id.trim().is_empty()
    {
        let author = r.sender_id.trim();
        let sender = if restricted(author) && !shared(author, actor, members) {
            ""
        } else {
            r.sender.trim()
        };
        out["replyTo"] = json!({"id":r.id.trim(),"sender":sender,"text":notice(&r.text, &r.subject_user_id)})
    }
    out["readBy"] = Value::Array(
        m.read_by
            .iter()
            .filter(|r| !restricted(&r.id))
            .map(|r| avatar(&r.id, &r.initials, &r.gender, profiles.get(r.id.trim())))
            .collect(),
    );
    out["reactions"]=Value::Array(m.reactions.iter().filter(|r| !restricted(&r.user_id)).map(|r|{
 let id=r.user_id.trim();
 let (name,initials,kind)=if missing(profiles.get(id),id){("Deleted user","DU","deleted")}else{(r.user_name.trim(),r.user_initials.trim(),gender(&r.user_gender))};
 json!({"emoji":r.emoji.trim(),"userId":id,"userName":name,"userInitials":initials,"userGender":kind,"reactedAtIso":r.reacted_at_iso.trim()})
 }).collect());
    out["attachments"] = Value::Array(
        m.attachments
            .iter()
            .filter(|a| !sender_blocked && !restricted(&a.owner_user_id))
            .map(|a| attachment(a, profiles))
            .collect(),
    );
    out
}

pub fn summary(m: &ChatMessage) -> &str {
    if !m.deleted_at_iso.trim().is_empty() {
        return "Deleted a message";
    }
    if !m.text.trim().is_empty() {
        return m.text.trim();
    }
    let Some(a) = m.attachments.first() else {
        return "";
    };
    match a.r#type.trim().to_ascii_lowercase().as_str() {
        "image" => "Sent an image",
        "event" => "Shared an event",
        "asset" => "Shared an asset",
        "voice" => "Sent a voice clip",
        "poll" => "Created a poll",
        "link" => "Shared a link",
        _ if !a.title.trim().is_empty() => a.title.trim(),
        _ => "Shared an attachment",
    }
}
pub fn canonicalize_poll(
    a: &mut ChatMessageAttachmentRecord,
    profiles: &HashMap<String, Document>,
) {
    a.description = poll_votes(a, |id, item| {
        let u = profiles.get(id);
        let field = |k: &str| u.map(|d| text(d, k)).filter(|s| !s.is_empty());
        let name = field("name").unwrap_or(id);
        let initials = field("initials")
            .map(str::to_owned)
            .unwrap_or_else(|| message_initials(name));
        let av = avatar(id, &initials, field("gender").unwrap_or(""), u);
        item["name"] = if missing(u, id) { "Deleted user" } else { name }.into();
        for key in ["initials", "gender", "imageUrl"] {
            item[key] = av[key].clone();
        }
        true
    });
}
