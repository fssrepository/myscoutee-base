use super::{
    chat::Chats,
    chat_membership::invitation_id,
    chat_page::{PageQuery, page},
    contact_permission::Permissions,
};
use crate::{
    common::sortable_date,
    domain::{
        accounts::{count, profile_strings},
        chat::{ChatDirectory, Directory, mapper::chat::text},
    },
};
use axum::http::StatusCode;
use mongodb::bson::{Bson, Document};
use serde_json::{Value, json};
use time::OffsetDateTime;

pub(super) fn available_peer(owner: &Document, peer: &Document) -> bool {
    visible_profile(owner, peer) && !blocked(owner, peer) && !blocked(peer, owner)
}

fn visible_profile(owner: &Document, peer: &Document) -> bool {
    text(peer, "deletedAtIso").is_empty()
        && !text(peer, "profileStatus").eq_ignore_ascii_case("deleted")
        && owner.get("workspaceGroupId").unwrap_or(&Bson::Null)
            == peer.get("workspaceGroupId").unwrap_or(&Bson::Null)
}

fn blocked(owner: &Document, peer: &Document) -> bool {
    owner
        .get_array("blockedUserIds")
        .into_iter()
        .flatten()
        .filter_map(Bson::as_str)
        .any(|id| id.trim() == text(peer, "userId"))
}

fn card(peer: &Document) -> Value {
    let name = text(peer, "name");
    let avatar = peer
        .get_array("images")
        .ok()
        .and_then(|v| v.first())
        .and_then(Bson::as_str)
        .unwrap_or_default();
    json!({
        "id": text(peer, "userId"), "name": if name.is_empty() { "Contact" } else { name },
        "initials": text(peer, "initials"), "city": text(peer, "city"), "avatarUrl": avatar
    })
}

impl Chats<'_> {
    pub async fn blocked_page(&self, query: PageQuery) -> Result<Value, StatusCode> {
        let ids = profile_strings(self.profile, "blockedUserIds");
        let (offset, limit) = query.bounds();
        let selected: Vec<_> = ids
            .iter()
            .skip(offset as usize)
            .take(limit as usize)
            .map(String::as_str)
            .collect();
        let users = self.access_profiles(selected.clone()).await?;
        let items = selected
            .into_iter()
            .map(|id| users.get(id).map(card).unwrap_or_else(|| json!({"id": id})))
            .collect();
        Ok(page(items, ids.len() as u64, offset))
    }

    pub async fn access_snapshot(
        &self,
        selected: Option<(&str, &str)>,
        pending: Option<i64>,
        hidden: Option<Vec<String>>,
    ) -> Result<Value, StatusCode> {
        let id = text(self.profile, "userId");
        if id.is_empty() || id == "anonymousUser" {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let mut rows = Permissions(self.db)
            .for_user(id)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let now = OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
        rows.retain(|r| {
            r.status != "archived"
                && (r.event_id.is_empty()
                    || (r.right_user_id == id
                        && r.status == "pending"
                        && (r.expires_at_iso.is_empty()
                            || i128::from(sortable_date(&r.expires_at_iso)) > now)))
        });
        rows.sort_by(|a, b| b.requested_at_iso.cmp(&a.requested_at_iso));
        let peers: Vec<_> = rows
            .iter()
            .map(|r| {
                if r.left_user_id == id {
                    r.right_user_id.as_str()
                } else {
                    r.left_user_id.as_str()
                }
            })
            .collect();
        let mut users = self.access_profiles(peers.clone()).await?;
        let hidden = hidden.unwrap_or_else(|| profile_strings(self.profile, "blockedUserIds"));
        let excluded: std::collections::HashSet<_> = hidden.iter().map(String::as_str).collect();
        let mut room = None;
        let mut records = Vec::new();
        for (r, peer_id) in rows.iter().zip(peers) {
            let Some(peer) = users.get(peer_id).filter(|p| {
                !excluded.contains(peer_id)
                    && visible_profile(self.profile, p)
                    && !blocked(p, self.profile)
            }) else {
                continue;
            };
            if r.event_id.is_empty() && selected == Some((peer_id, r.group_chat_id.as_str())) {
                let pending = r.status == "pending" && r.requested_by == id;
                if pending || r.status == "approved" {
                    room = if !pending && r.group_chat_id.is_empty() {
                        self.direct_chat(id, peer_id).await?
                    } else {
                        Directory(self.db)
                            .find_by_owner_user_id_and_chat_id(id, &invitation_id(r))
                            .await
                            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
                    };
                }
            }
            let mut contact = card(peer);
            contact["userId"] = json!(peer_id);
            contact["gender"] = json!(if text(peer, "gender") == "woman" {
                "woman"
            } else {
                "man"
            });
            contact["headline"] = json!("");
            contact["methods"] = json!([]);
            contact["createdAtIso"] = json!(r.requested_at_iso);
            contact["updatedAtIso"] =
                json!(r.decided_at_iso.as_ref().unwrap_or(&r.requested_at_iso));
            let mut record = json!({
                "id": r.id, "status": r.status, "requestedBy": r.requested_by,
                "requestedAtIso": r.requested_at_iso, "decidedAtIso": r.decided_at_iso,
                "version": r.version, "contact": contact
            });
            for (key, value) in [
                ("eventId", &r.event_id),
                ("message", &r.message),
                ("groupChatId", &r.group_chat_id),
            ] {
                if !value.is_empty() {
                    record[key] = json!(value);
                }
            }
            records.push(record);
        }
        let mut result = json!({
            "records": records, "contacts": [],
            "pendingCount": pending.unwrap_or_else(|| count(self.profile, "contactRequestsPending")),
            "blockedCount": hidden.len()
        });
        if let Some(chat) = room {
            users.insert(id.to_owned(), self.profile.clone());
            result["chat"] = crate::domain::chat::mapper::chat::chat(&chat, &users, true);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}};
    use mongodb::bson::doc;

    fn chats<'a>(mongo: &'a Mongo, profile: &'a Document, redis: &'a Client) -> Chats<'a> {
        Chats {
            #[cfg(feature = "transport")]
            inbox_client: None,
            notifications: Default::default(), sessions: Default::default(), firebase: false,
            demo: false, redis, db: &mongo.db, profile, presentation: Default::default(),
        }
    }

    fn event(id: &str, peer: &str) -> Document {
        doc! {"_id": id, "eventId": "e", "leftUserId": peer, "rightUserId": "b",
              "requestedBy": peer, "status": "pending", "requestedAtIso": "2026-02-01"}
    }

    #[tokio::test]
    async fn filters_invisible_requests_and_peers_before_sorting() {
        let owner = doc! {"userId": "b", "contactRequestsPending": 1, "blockedUserIds": [" z ", 1, ""]};
        let mut expired = event("expired", "a");
        expired.insert("expiresAtIso", "2000-01-01T00:00:00Z");
        let mut active = event("active", "a");
        active.insert("expiresAtIso", "2999-01-01T00:00:00Z");
        let mut closed = event("closed", "a");
        closed.insert("status", "approved");
        let mut outgoing = event("outgoing", "b");
        outgoing.insert("rightUserId", "a");
        let mut archived = event("archived", "a");
        archived.insert("status", "archived");
        let group = doc! {"_id": "group", "leftUserId": "b", "rightUserId": "a", "status": "approved",
            "message": "Hello", "groupChatId": "g", "version": 3, "requestedAtIso": "2026-01-01", "decidedAtIso": "2026-01-02"};
        let mut records = vec![expired, closed, outgoing, archived, group, active];
        for id in ["missing", "deleted", "old", "z", "blocked", "foreign"] {
            records.push(event(id, id));
        }
        let peer = doc! {"userId": "a", "gender": " woman ", "images": [{"private": true}]};
        let users = vec![
            peer.clone(), doc! {"userId": "deleted", "profileStatus": "DELETED"},
            doc! {"userId": "old", "deletedAtIso": "yesterday"}, doc! {"userId": "z"},
            doc! {"userId": "blocked", "blockedUserIds": [" b "]}, doc! {"userId": "foreign", "workspaceGroupId": "other"},
        ];
        for user in &users {
            assert_eq!(available_peer(&owner, user), user == &peer);
        }
        let mongo = Mongo::new(vec![cursor("chatAccess", records), cursor("users", users)]).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let result = chats(&mongo, &owner, &redis).access_snapshot(None, None, None).await.unwrap();
        assert_eq!(result["contacts"], json!([]));
        assert_eq!(result["pendingCount"], 1);
        assert_eq!(result["blockedCount"], 1);
        assert!(result.get("chat").is_none());
        let items = result["records"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "active");
        assert_eq!(items[0]["eventId"], "e");
        assert_eq!(items[0]["contact"], json!({
            "id": "a", "userId": "a", "name": "Contact", "initials": "", "city": "", "avatarUrl": "",
            "gender": "woman", "headline": "", "methods": [], "createdAtIso": "2026-02-01", "updatedAtIso": "2026-02-01",
        }));
        assert_eq!(items[1]["id"], "group");
        assert_eq!(items[1]["message"], "Hello");
        assert_eq!(items[1]["groupChatId"], "g");
        assert_eq!(items[1]["contact"]["updatedAtIso"], "2026-01-02");
        assert_eq!(mongo.commands().len(), 2);
    }

    #[tokio::test]
    async fn returns_selected_room_with_current_counters() {
        let pending = doc! {"_id": "pair", "leftUserId": "a", "rightUserId": "b",
            "requestedBy": "b", "status": "pending", "version": 3};
        let mongo = Mongo::new(vec![
            cursor("chatAccess", vec![pending]),
            cursor("users", vec![doc! {"userId": "a", "name": "Peer"}]),
            cursor("chats", vec![doc! {"id": "c-contact-YQpi.4", "memberIds": ["a", "b"]}]),
        ]).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId": "b", "blockedUserIds": ["a"], "contactRequestsPending": 3};
        let result = chats(&mongo, &owner, &redis)
            .access_snapshot(Some(("a", "")), Some(1), Some(vec![])).await.unwrap();
        assert_eq!(result["chat"]["id"], "c-contact-YQpi.4");
        assert_eq!(result["chat"]["members"].as_array().unwrap().len(), 2);
        assert_eq!(result["records"][0]["contact"]["gender"], "man");
        assert_eq!(result["pendingCount"], 1);
        assert_eq!(result["blockedCount"], 0);
        assert_eq!(mongo.commands()[2].get_document("filter").unwrap(),
            &doc! {"ownerUserId": "b", "id": "c-contact-YQpi.4", "archivedAtIso": null});
    }

    #[tokio::test]
    async fn only_reads_rooms_still_visible_after_commit() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId": "b"};
        let peer = doc! {"userId": "a"};
        let pending = doc! {"_id": "pair", "leftUserId": "a", "rightUserId": "b",
            "requestedBy": "b", "status": "pending", "version": 3};
        let mut approved = pending.clone();
        approved.insert("status", "approved");
        approved.insert("requestedBy", "a");
        let mut grouped = approved.clone();
        grouped.insert("groupChatId", "g");
        let mut rejected = grouped.clone();
        rejected.insert("status", "rejected");
        let mut incoming = pending.clone();
        incoming.insert("requestedBy", "a");
        let mut other = approved.clone();
        other.insert("leftUserId", "other");
        let shared = vec![
            doc! {"ownerUserId": "b", "id": "direct"},
            doc! {"ownerUserId": "a", "id": "direct"},
        ];
        for (action, group, current, rows, blocked, rooms, expected) in [
            ("request", "", &pending, vec![incoming, other, event("active", "a"), rejected.clone(), grouped.clone()],
                false, None, None),
            ("request", "", &pending, vec![pending.clone()], true, None, None),
            ("approve", "", &approved, vec![approved.clone()], false, Some(vec![shared[0].clone()]), None),
            ("approve", "", &approved, vec![approved.clone()], false, Some(shared), Some("direct")),
            ("approve", "g", &grouped, vec![grouped.clone()], false, Some(vec![doc! {"id": "g"}]), Some("g")),
            ("reject", "g", &rejected, vec![grouped.clone()], false, None, None),
            ("request", "", &pending, vec![doc! {"_id": "pair", "leftUserId": "a", "rightUserId": "b",
                "status": "rejected"}], false, None, None),
        ] {
            let mut profile = peer.clone();
            if blocked {
                profile.insert("blockedUserIds", vec!["b"]);
            }
            let mut replies = vec![
                cursor("users", vec![owner.clone(), peer.clone()]),
                cursor("chatAccess", vec![current.clone()]),
                doc! {"ok": 1},
                cursor("chatAccess", rows),
                cursor("users", vec![profile, doc! {"userId": "other"}]),
            ];
            let reads_room = rooms.is_some();
            if let Some(rooms) = rooms {
                replies.push(cursor("chats", rooms));
            }
            let mongo = Mongo::new(replies).await;
            let command = serde_json::from_value(json!({"action":action,"groupChatId":group})).unwrap();
            let result = chats(&mongo, &owner, &redis).change_access("a", command).await.unwrap();
            assert_eq!(result.get("chat").map(|room| room["id"].as_str().unwrap()), expected);
            let commands = mongo.commands();
            assert_eq!(commands.len(), if reads_room { 6 } else { 5 });
            assert!(commands[0].get_bool("startTransaction").unwrap());
            assert!(commands[2].contains_key("commitTransaction"));
            assert!(!commands[3].contains_key("txnNumber"));
        }
    }

    #[tokio::test]
    async fn invalid_actors_and_failed_transactions_do_not_read_rooms() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let mongo = Mongo::new(vec![cursor("users", vec![]), doc! {"ok": 1}]).await;
        for (id, target, status) in [
            ("", "a", StatusCode::UNAUTHORIZED), ("anonymousUser", "a", StatusCode::UNAUTHORIZED),
            ("b", "", StatusCode::NOT_FOUND), ("b", "b", StatusCode::NOT_FOUND), ("b", "a", StatusCode::NOT_FOUND),
        ] {
            let owner = doc! {"userId": id};
            let result = chats(&mongo, &owner, &redis).change_access(target, Default::default()).await;
            assert_eq!(result, Err(status));
        }
        let commands = mongo.commands();
        assert_eq!(commands.len(), 2);
        assert!(commands[1].contains_key("abortTransaction"));
    }

    #[tokio::test]
    async fn blocked_page_preserves_order_missing_profiles_and_cursor() {
        let mongo = Mongo::new(vec![cursor("users", vec![
            doc! {"userId": "a", "name": " A ", "initials": "A", "city": "Paris", "images": ["first", "second"]}
        ])]).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId": "b", "blockedUserIds": ["missing", " a ", "c"]};
        let chats = chats(&mongo, &owner, &redis);
        let query = serde_json::from_value(json!({"limit": 2})).unwrap();
        assert_eq!(chats.blocked_page(query).await.unwrap(), json!({
            "items": [{"id":"missing"}, {"id":"a", "name":"A", "initials":"A", "city":"Paris", "avatarUrl":"first"}],
            "total": 3, "nextCursor":"2"
        }));
        let query = serde_json::from_value(json!({"cursor":"3"})).unwrap();
        assert_eq!(chats.blocked_page(query).await.unwrap(), json!({"items":[], "total":3, "nextCursor":null}));
        assert_eq!(mongo.commands().len(), 1);
    }

    #[tokio::test]
    async fn rejects_anonymous_and_propagates_read_errors() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let failure = doc! {"ok": 0, "code": 2, "errmsg": "read failed"};
        let mongo = Mongo::new(vec![
            failure.clone(), cursor("chatAccess", vec![event("active", "a")]), failure.clone(), failure.clone(),
            cursor("chatAccess", vec![doc! {"_id": "pair", "leftUserId": "a", "rightUserId": "b",
                "status": "pending", "requestedBy": "b"}]),
            cursor("users", vec![doc! {"userId": "a"}]), failure,
        ]).await;
        for id in ["", "anonymousUser", "b", "b"] {
            let owner = doc! {"userId": id};
            let result = chats(&mongo, &owner, &redis).access_snapshot(None, None, None).await;
            assert_eq!(result.err(), Some(if id == "b" { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::UNAUTHORIZED }));
        }
        let owner = doc! {"userId": "b", "blockedUserIds": ["a"]};
        let result = chats(&mongo, &owner, &redis).blocked_page(PageQuery::default()).await;
        assert_eq!(result.err(), Some(StatusCode::SERVICE_UNAVAILABLE));
        let owner = doc! {"userId": "b"};
        let result = chats(&mongo, &owner, &redis).access_snapshot(Some(("a", "")), None, None).await;
        assert_eq!(result, Err(StatusCode::SERVICE_UNAVAILABLE));
        assert_eq!(mongo.commands().len(), 7);
    }
}
