use crate::{
    common::initials,
    domain::{accounts::profile_strings, chat::Chat},
};
use mongodb::bson::Document;
use serde_json::{Value, json};
use std::collections::HashMap;

pub fn text<'a>(u: &'a Document, k: &str) -> &'a str {
    u.get_str(k).unwrap_or_default().trim()
}
pub fn nullable(s: &str) -> Option<&str> {
    let v = s.trim();
    (!v.is_empty()).then_some(v)
}
pub(in crate::domain::chat) fn blocked(owner: &Document, peer: &Document) -> bool {
    owner
        .get_array("blockedUserIds")
        .into_iter()
        .flatten()
        .filter_map(mongodb::bson::Bson::as_str)
        .any(|id| id.trim() == text(peer, "userId"))
}

pub fn member(u: &Document, status: &str) -> Value {
    let id = text(u, "userId");
    let name = nullable(text(u, "name")).unwrap_or(id);
    let abbr = nullable(text(u, "initials"))
        .map(str::to_owned)
        .unwrap_or_else(|| initials(name));
    let gender = if text(u, "gender").eq_ignore_ascii_case("woman") {
        "woman"
    } else {
        "man"
    };
    json!({"id":id,"name":name,"initials":abbr,"gender":gender,"imageUrl":profile_strings(u,"images").first(),"status":if status=="pending"{"pending"}else{"accepted"}})
}
pub fn support(c: &Chat) -> bool {
    c.channel_type.trim().eq_ignore_ascii_case("supportCase")
        || c.support_case.is_some()
        || c.chat_id.trim().starts_with("c-support-admin-")
}
fn support_case(c: &Chat) -> Value {
    if !support(c) {
        return Value::Null;
    }
    let mut out = json!({"status":"pending","assignee":null,"updatedAtIso":""});
    if let Some(record) = &c.support_case {
        let status = record.status.trim().to_ascii_lowercase();
        if matches!(status.as_str(), "warned" | "picked" | "solved" | "blocked") {
            out["status"] = status.into()
        }
        out["updatedAtIso"] = record.updated_at_iso.trim().into();
        if let Some(a) = &record.assignee
            && !a.user_id.trim().is_empty()
        {
            out["assignee"] = json!({"userId":a.user_id.trim(),"name":a.name.trim(),"initials":a.initials.trim()});
        }
    }
    out
}
pub fn revision(c: &Chat) -> i64 {
    c.revision.unwrap_or(1).max(1)
}
pub fn unread(c: &Chat) -> i32 {
    c.unread.unwrap_or_default().max(0)
}

pub fn chat(c: &Chat, users: &HashMap<String, Document>, extended: bool) -> Value {
    let members = c
        .member_ids
        .iter()
        .filter_map(|id| users.get(id.trim()))
        .map(|u| member(u, "accepted"))
        .collect::<Vec<_>>();
    let mut out = json!({"id":c.chat_id.trim(),"avatar":c.avatar.trim(),"title":c.title.trim(),"lastMessage":c.last_message.trim(),"lastSenderId":c.last_sender_id.trim(),
 "memberIds":c.member_ids,"members":members,"unread":unread(c),"dateIso":nullable(&c.date_iso),
 "contextStartAtIso":nullable(&c.context_start_at_iso),"contextEndAtIso":nullable(&c.context_end_at_iso),"channelType":nullable(&c.channel_type),"ownerId":nullable(&c.owner_id),
 "distanceKm":c.distance_km,"distanceMetersExact":c.distance_meters_exact,"supportCase":support_case(c),"ownerStatus":nullable(&c.owner_status),"revision":revision(c)});
    if c.contact_group {
        out["contactGroup"] = true.into();
    }
    if !c.invited_by_user_id.is_empty() && c.invited_by_user_id != c.owner_user_id
        && c.member_ids.contains(&c.invited_by_user_id)
    {
        out["invitedByUserId"] = json!(c.invited_by_user_id);
    }
    if extended {
        out["eventId"] = c.event_id.trim().into();
        out["subEventId"] = c.sub_event_id.trim().into();
        out["groupId"] = c.group_id.trim().into();
        out["caseOfferId"] = json!(nullable(&c.case_offer_id));
        out["metrics"] = Value::Null;
        out["navigationContext"] = Value::Null;
    }
    out
}

pub fn header(c: &Chat, known: Option<i64>, menu: &Value) -> Value {
    let revision = revision(c);
    json!({"revision":revision,"changed":known!=Some(revision),"ownerStatus":nullable(&c.owner_status),"unread":unread(c),
 "lastMessage":c.last_message.trim(),"lastSenderId":nullable(&c.last_sender_id),"dateIso":nullable(&c.date_iso),"contextStartAtIso":nullable(&c.context_start_at_iso),
 "contextEndAtIso":nullable(&c.context_end_at_iso),"chats":menu["chats"],"chatCounters":menu["chat"]})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::chat::{SupportCaseAssigneeRecord, SupportCaseRecord};
    use mongodb::bson::doc;

    #[test]
    fn support_cases_only_expose_normalized_status_assignee_and_time() {
        let view = |room: &Chat| chat(room, &HashMap::new(), false)["supportCase"].clone();
        let pending = json!({"status":"pending","assignee":null,"updatedAtIso":""});
        let mut room = Chat::default();
        assert_eq!(view(&room), Value::Null);
        room.chat_id = " c-support-admin-42 ".into();
        assert_eq!(view(&room), pending);
        room.chat_id = "plain".into();
        room.channel_type = " SUPPORTCASE ".into();
        assert_eq!(view(&room), pending);
        room.channel_type.clear();
        room.support_case = Some(SupportCaseRecord::default());
        assert_eq!(view(&room), pending);
        room.support_case = Some(SupportCaseRecord {
            status: "other".into(),
            assignee: Some(SupportCaseAssigneeRecord { user_id: " ".into(), ..Default::default() }),
            ..Default::default()
        });
        assert_eq!(view(&room), pending);
        for status in ["Warned", "Picked", "Solved", "Blocked"] {
            room.support_case = Some(SupportCaseRecord {
                status: format!(" {status} "),
                assignee: Some(SupportCaseAssigneeRecord {
                    user_id: " a ".into(), name: " Ada ".into(), initials: " A ".into(),
                }),
                updated_at_iso: " now ".into(),
            });
            assert_eq!(view(&room), json!({"status":status.to_ascii_lowercase(),"updatedAtIso":"now",
                "assignee":{"userId":"a","name":"Ada","initials":"A"}}));
        }
    }

    #[test]
    fn members_and_inviter_are_limited_to_the_room() {
        let profile = doc! {"userId":" a ","name":" 😀 Örs Test ","gender":" WOMAN ","images":[" "," icon ","other"]};
        assert_eq!(member(&profile, "pending"), json!({"id":"a","name":"😀 Örs Test","initials":"😀Ö",
            "gender":"woman","imageUrl":"icon","status":"pending"}));
        let people = HashMap::from([("a".to_owned(), profile)]);
        let mut room = Chat {
            owner_user_id: "viewer".into(), member_ids: vec!["a".into(), "viewer".into()],
            contact_group: true, revision: Some(0), unread: Some(-1), ..Default::default()
        };
        for inviter in ["viewer", "missing", "a"] {
            room.invited_by_user_id = inviter.into();
            let dto = chat(&room, &people, true);
            assert_eq!(dto.get("invitedByUserId").is_some(), inviter == "a");
            assert_eq!(dto["members"].as_array().unwrap().len(), 1);
            assert_eq!(dto["members"][0]["status"], "accepted");
            assert_eq!(dto["contactGroup"], true);
            assert_eq!(dto["revision"], 1);
            assert_eq!(dto["unread"], 0);
        }
    }
}
