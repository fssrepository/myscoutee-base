pub(in crate::domain::chat) fn message_time(time: time::OffsetDateTime) -> String {
    format!(
        "{}:{:02} {}",
        (time.hour() + 11) % 12 + 1,
        time.minute(),
        if time.hour() < 12 { "AM" } else { "PM" }
    )
}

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

fn poll_options(a: &ChatMessageAttachmentRecord, mut visit: impl FnMut(&mut Value) -> bool) -> String {
    let raw = a.description.trim();
    if !a.r#type.trim().eq_ignore_ascii_case("poll") {
        return raw.to_owned();
    }
    let Ok(mut poll) = serde_json::from_str::<Value>(raw) else {
        return raw.to_owned();
    };
    let mut changed = false;
    for opt in poll.get_mut("options").and_then(Value::as_array_mut).into_iter().flatten() {
        if opt.is_object() {
            changed |= visit(opt);
        }
    }
    if changed { poll.to_string() } else { raw.to_owned() }
}

pub(in crate::domain::chat) fn poll_votes(
    a: &ChatMessageAttachmentRecord,
    hidden: impl Fn(&str) -> bool,
    mut visit: impl FnMut(&str, &mut Value) -> bool,
) -> String {
    poll_options(a, |option| {
        let Some(votes) = option.get_mut("votes").and_then(Value::as_array_mut) else { return false };
        let count = votes.len();
        votes.retain(|v| !hidden(v["userId"].as_str().unwrap_or_default().trim()));
        let mut changed = count != votes.len();
        for vote in votes {
            if let Some(id) = vote["userId"].as_str().and_then(nullable).map(str::to_owned) {
                changed |= visit(&id, vote);
            }
        }
        changed
    })
}

// A client may see only some voters. Merge its own choice into the complete stored poll.
pub(in crate::domain::chat) fn merge_votes(
    stored: &mut Vec<ChatMessageAttachmentRecord>, submitted: Vec<ChatMessageAttachmentRecord>, actor: &str,
) {
    let mut matched = false;
    for poll in submitted.iter().filter(|a| a.r#type == "poll") {
        let Some(item) = stored.iter_mut().find(|a| a.r#type == "poll" && a.id == poll.id) else {
            continue;
        };
        matched = true;
        let mut choice = String::new();
        let mut selected = Value::Null;
        let mine = |vote: &Value| vote["userId"].as_str().is_some_and(|id| id.trim() == actor);
        poll_options(poll, |option| {
            for vote in option["votes"].as_array().into_iter().flatten().filter(|v| mine(v)) {
                choice = option["id"].as_str().unwrap_or_default().trim().to_owned();
                selected = vote.clone();
            }
            false
        });
        item.description = poll_options(item, |option| {
            let add = !choice.is_empty() && option["id"].as_str().is_some_and(|id| id.trim() == choice);
            if add && !option["votes"].is_array() {
                option["votes"] = json!([]);
            }
            let Some(votes) = option.get_mut("votes").and_then(Value::as_array_mut) else { return false };
            let count = votes.len();
            votes.retain(|v| !mine(v));
            if add {
                votes.push(selected.clone());
            }
            add || votes.len() != count
        });
    }
    if !matched {
        *stored = submitted;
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
            poll_votes(a, |_| false, |id, _| {
                ids.push(id.to_owned());
                false
            });
        }
    }
    ids
}
fn attachment(a: &ChatMessageAttachmentRecord, profiles: &HashMap<String, Document>, hidden: impl Fn(&str) -> bool) -> Value {
    let description = poll_votes(a, hidden, |id, v| {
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
            .map(|a| attachment(a, profiles, restricted))
            .collect(),
    );
    out
}

pub(crate) fn preview_subject(m: &ChatMessage) -> Option<&str> {
    if m.deleted_at_iso.trim().is_empty() {
        nullable(&m.subject_user_id)
    } else {
        None
    }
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
    a.description = poll_votes(a, |_| false, |id, item| {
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

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::doc;

    fn poll(yes: Value, no: Value) -> ChatMessageAttachmentRecord {
        ChatMessageAttachmentRecord {
            id: "vote".into(), r#type: "poll".into(), title: "Choose".into(),
            description: json!({"options":[null,{"id":"yes","votes":yes},
                {"id":"no","votes":no},{"id":"maybe"}]}).to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn only_change_the_actor_vote_and_filter_blocked_voters_at_read_time() {
        let old = poll(json!([{"userId":"a","name":"Alex"},{"userId":"c"}]), json!([{"userId":"b"}]));
        let image = ChatMessageAttachmentRecord { id:"other".into(), r#type:"image".into(), ..Default::default() };
        let mut second = old.clone();
        second.id = "second".into();
        let mut stored = vec![image.clone(), second.clone(), old.clone()];
        let mut incoming = poll(json!([{"userId":"b"},{"userId":"forged"}]), json!([]));
        incoming.title = "Replaced".into();
        merge_votes(&mut stored, vec![image.clone(),incoming], "b");
        assert_eq!(stored.len(),3);
        assert!(stored[0] == image && stored[1] == second);
        assert_eq!(stored[2].title,"Choose");
        let mut msg = ChatMessage { attachments:vec![stored[2].clone()], ..Default::default() };
        assert_eq!(profile_ids(std::slice::from_ref(&msg)), ["a","c","b"]);
        let users = HashMap::from([
            ("a".into(), doc! {"userId":"a","blockedUserIds":["b"]}),
            ("b".into(), doc! {"userId":"b"}),
            ("c".into(), doc! {"userId":"c"}),
        ]);
        let view = message(&msg, "b", &users, &[]);
        let description = view["attachments"][0]["description"].as_str().unwrap();
        assert_eq!(description, poll(json!([{"userId":"c"},{"userId":"b"}]),json!([])).description);
        let other = message(&msg, "c", &users, &[]);
        assert!(other["attachments"][0]["description"].as_str().unwrap().contains("Alex"));
        merge_votes(&mut msg.attachments, vec![poll(json!([]),json!([]))], "b");
        assert_eq!(profile_ids(&[msg]), ["a","c"]);
        merge_votes(&mut stored, vec![image.clone()], "b");
        assert!(stored == [image]);
    }

    #[test]
    fn submission_without_a_choice_withdraws_only_the_actor_vote() {
        for raw in ["{}", "{", "null"] {
            let item = poll(json!([{"userId":"a"},{"userId":"b"}]), json!([]));
            let incoming = ChatMessageAttachmentRecord { description: raw.into(), ..item.clone() };
            let mut stored = vec![item];
            merge_votes(&mut stored, vec![incoming], "b");
            assert!(stored == [poll(json!([{"userId":"a"}]), json!([]))]);
        }
    }

    #[test]
    fn new_option_and_unmatched_poll_do_not_disturb_the_other_votes() {
        let mut stored = vec![];
        let initial = poll(json!([{"userId":"a"}]),json!([]));
        merge_votes(&mut stored, vec![initial.clone()], "b");
        assert!(stored == [initial]);
        let submitted = ChatMessageAttachmentRecord {
            description: json!({"options":[{"id":"maybe","votes":[{"userId":"b"}]}]}).to_string(),
            ..stored[0].clone()
        };
        merge_votes(&mut stored, vec![submitted], "b");
        let body: Value = serde_json::from_str(&stored[0].description).unwrap();
        assert_eq!(body["options"][3]["votes"], json!([{"userId":"b"}]));
        assert_eq!(body["options"][1]["votes"], json!([{"userId":"a"}]));
    }

    #[test]
    fn legacy_numeric_voters_are_searchable_without_resolving_profiles() {
        let users = HashMap::from([("1".into(), doc! {"userId":"1","name":"wrong profile"})]);
        let mut item = poll(json!([{"userId":1}]), json!([]));
        let original = item.description.clone();
        canonicalize_poll(&mut item, &users);
        assert_eq!(item.description, original);
        let mut message = ChatMessage { attachments: vec![item], ..Default::default() };
        message.refresh_message_search_fields();
        assert_eq!(message.poll_voter_user_ids, ["1"]);
    }

    #[test]
    fn current_profiles_replace_submitted_names_and_deleted_votes_are_anonymous() {
        let users = HashMap::from([
            ("a".into(), doc! {"userId":"a","name":"Ada Del Mar","gender":"female","images":["photo"]}),
            ("b".into(), doc! {"userId":"b","name":"Bob","initials":"BB","gender":"system"}),
            ("c".into(), doc! {"userId":"c","profileStatus":"deleted"}),
            ("d".into(), doc! {"userId":"d","status":"D"}),
        ]);
        let mut item = poll(json!([{"userId":"a","name":"forged"},{"userId":"b"},{"userId":"c"},{"userId":"missing"}]),json!([]));
        canonicalize_poll(&mut item, &users);
        let canonical: Value = serde_json::from_str(&item.description).unwrap();
        let votes = &canonical["options"][1]["votes"];
        assert_eq!(votes[0],json!({"userId":"a","name":"Ada Del Mar","initials":"AM","gender":"woman","imageUrl":"photo"}));
        assert_eq!(votes[1]["initials"], "BB");
        assert_eq!(votes[1]["gender"], "system");
        for i in [2,3] {
            assert_eq!(votes[i]["name"],"Deleted user");
            assert_eq!(votes[i]["gender"],"deleted");
            assert_eq!(votes[i]["initials"],"DU");
        }
        let masked = poll(json!([
            {"userId":"c","name":"Old"},
            {"userId":"c","name":"Deleted user"},
            {"userId":"d","name":"Deleted user","initials":"DU"},
            {"userId":"d","name":"Deleted user","initials":"DU","gender":"deleted","imageUrl":"old"},
        ]),json!([]));
        let rendered = attachment(&masked, &users, |_| false);
        let raw = rendered["description"].as_str().unwrap();
        assert!(!raw.contains("Old") && !raw.contains("old"));
        item.status = " unavailable ".into();
        item.unavailable_reason = "removed".into();
        item.lifecycle_revision = Some(7);
        item.size_bytes = Some(123);
        let unavailable = attachment(&item, &users, |_| false);
        assert_eq!(unavailable["status"], "unavailable");
        assert_eq!(unavailable["sizeBytes"], 123);
        assert!(unavailable.get("lifecycleRevision").is_none());
        assert_eq!(unavailable["unavailableReason"], "removed");
        assert_eq!(unavailable["description"], item.description);
        assert_eq!(message_initials(" "), "CH");
        assert_eq!(message_initials("éva"), "ÉV");
        assert_eq!(gender("deleted"), "deleted");
    }

    #[test]
    fn deleted_senders_reactions_and_empty_replies_do_not_expose_stale_metadata() {
        use crate::domain::chat::{ChatAvatarRecord, ChatMessageReactionRecord, ChatMessageReplyRecord};
        let users = HashMap::from([
            ("a".into(),doc! {"userId":"a","status":"d"}), ("c".into(),doc! {"userId":"c"}),
        ]);
        let msg = ChatMessage {
            id:"m".into(), sender:"Old".into(), text:"welcome".into(),
            sender_avatar:Some(ChatAvatarRecord {id:"a".into(),..Default::default()}),
            reactions:vec![
                ChatMessageReactionRecord {user_id:"a".into(),user_name:"Old".into(),..Default::default()},
                ChatMessageReactionRecord {user_id:"gone".into(),user_initials:"O".into(),..Default::default()},
                ChatMessageReactionRecord {
                    user_id:"c".into(),user_name:" Chris ".into(),user_gender:" Female ".into(),
                    emoji:" ok ".into(),reacted_at_iso:" then ".into(),..Default::default()
                },
            ],
            reply_to:Some(ChatMessageReplyRecord::default()), ..Default::default()
        };
        let row = message(&msg, "a", &users, &[("m","Welcome!")]);
        assert_eq!(row["text"],"Welcome!");
        assert_eq!(row["senderName"],"Deleted user");
        for i in [0, 1] {
            assert_eq!(row["reactions"][i]["userName"],"Deleted user");
            assert_eq!(row["reactions"][i]["userInitials"],"DU");
            assert_eq!(row["reactions"][i]["userGender"],"deleted");
        }
        assert_eq!(row["reactions"][2]["userName"],"Chris");
        assert_eq!(row["reactions"][2]["userGender"],"woman");
        assert_eq!(row["reactions"][2]["emoji"],"ok");
        assert_eq!(row["reactions"][2]["reactedAtIso"],"then");
        assert!(row["replyTo"].is_null());
    }

    #[test]
    fn preview_prefers_deletion_then_text_then_the_first_attachment() {
        let mut msg = ChatMessage::default();
        assert_eq!(summary(&msg), "");
        for (kind, expected) in [
            ("image","Sent an image"), ("voice","Sent a voice clip"), ("poll","Created a poll"),
            ("asset","Shared an asset"), ("link","Shared a link"), ("event","Shared an event"),
            ("unknown","Shared an attachment"),
        ] {
            msg.attachments = vec![ChatMessageAttachmentRecord {r#type:kind.into(),..Default::default()}];
            assert_eq!(summary(&msg), expected);
        }
        msg.attachments[0].title = " Book ".into();
        assert_eq!(summary(&msg), "Book");
        msg.text = " Hello ".into();
        assert_eq!(summary(&msg), "Hello");
        msg.deleted_at_iso = "now".into();
        assert_eq!(summary(&msg), "Deleted a message");
    }

    #[test]
    fn malformed_and_unchanged_polls_are_preserved() {
        for raw in ["{","null","{}",r#"{"options":{}}"#,r#"{"options":[1,[],{"votes":[null,{}]}]}"#] {
            let item = ChatMessageAttachmentRecord { description:raw.into(), ..poll(json!([]),json!([])) };
            let mut stored = vec![item.clone()];
            merge_votes(&mut stored, vec![item], "x");
            assert_eq!(stored[0].description, raw);
            assert_eq!(poll_votes(&stored[0], |_| false, |_,_| false), raw);
        }
    }
}
