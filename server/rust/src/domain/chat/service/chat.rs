use crate::{
    common::{distinct_ids, iso, name_uuid},
    domain::{
        accounts::menu_counters,
        chat::{
            Chat, ChatDirectory, Directory, Permissions,
            mapper::{
                chat::{self as mapper, nullable, text},
                chat_message::message_initials,
            },
        },
    },
};
use axum::http::StatusCode;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{TryStreamExt, future::BoxFuture};
use mongodb::{
    Database,
    bson::{Document, doc},
    error,
};
use serde_json::Value;
use std::collections::HashMap;
use time::OffsetDateTime;

const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
type Restriction =
    for<'a> fn(&'a Database, &'a Chat, &'a Document) -> BoxFuture<'a, error::Result<bool>>;
type SavedContacts =
    for<'a> fn(&'a Database, &'a str, &'a [&'a str]) -> BoxFuture<'a, error::Result<bool>>;

pub struct PageDetails {
    pub metrics: Value,
    pub navigation_context: Value,
}
type PresentPage = for<'a> fn(
    &'a Database,
    &'a mut [Chat],
) -> BoxFuture<'a, error::Result<HashMap<String, PageDetails>>>;
#[derive(Clone, Copy, Default)]
pub struct Presentation {
    pub present_page: Option<PresentPage>,
    pub system_text: &'static [(&'static str, &'static str)],
    pub channels: &'static [(&'static str, &'static str)],
    pub member_page: Option<super::chat_page::Members>,
    pub counters: Option<fn(&Document) -> Value>,
    pub restrict: Option<Restriction>,
    pub moderate: Option<Restriction>,
    pub saved_contacts: Option<SavedContacts>,
}
pub struct Chats<'a> {
    #[cfg(feature = "transport")]
    pub inbox_client: Option<std::sync::Arc<crate::common::transport::Client>>,
    pub notifications: crate::domain::notifications::Routing,
    pub sessions: std::sync::Arc<super::chat_web_socket_session_registry::SessionRegistry>,
    pub firebase: bool,
    pub demo: bool,
    pub redis: &'a crate::common::redis::Client,
    pub db: &'a Database,
    pub profile: &'a Document,
    pub presentation: Presentation,
}
pub struct Snapshot {
    pub actor: Document,
    pub records: Vec<Chat>,
    pub viewer: usize,
}
impl Snapshot {
    pub fn chat(&self) -> &Chat {
        &self.records[self.viewer]
    }
}

pub fn admin(u: &Document) -> bool {
    matches!(text(u, "userId"), "admin-demo-ava" | "admin-demo-noel")
        || text(u, "hostTier").eq_ignore_ascii_case("admin")
        || text(u, "statusText").eq_ignore_ascii_case("admin workspace")
}

pub(super) fn request_room_id(left: &str, right: &str, version: Option<i64>, pending: bool) -> String {
    let id = format!("c-contact-{}", URL_SAFE_NO_PAD.encode(format!("{left}\n{right}")));
    match version {
        Some(v) => format!("{id}.{}", v.wrapping_add(i64::from(pending))),
        None => id,
    }
}

pub fn owner_key(owner: &str, id: &str) -> String {
    format!(
        "chat-owner-copy:{}",
        name_uuid(&format!("{}|{}", owner.trim(), id.trim()))
    )
}

impl Chats<'_> {
    pub(super) fn menu(&self, u: &Document) -> Value {
        self.presentation.counters.unwrap_or(menu_counters)(u)
    }

    pub async fn profiles(&self, ids: Vec<&str>) -> Result<HashMap<String, Document>, StatusCode> {
        self.project_profiles(ids, false).await
    }

    pub(super) async fn access_profiles(&self, ids: Vec<&str>) -> Result<HashMap<String, Document>, StatusCode> {
        self.project_profiles(ids, true).await
    }

    async fn project_profiles(&self, ids: Vec<&str>, access: bool) -> Result<HashMap<String, Document>, StatusCode> {
        let ids = distinct_ids(ids);
        let mut result = HashMap::new();
        if ids.is_empty() {
            return Ok(result);
        }
        let mut fields = doc!{"userId":1,"name":1,"initials":1,"gender":1,"images":1,"status":1,"profileStatus":1,"deletedAtIso":1,"workspaceGroupId":1};
        if access {
            fields.extend(doc!{"city":1, "blockedUserIds":1});
        }
        let mut rows = self.db.collection::<Document>("users")
            .find(doc!{"userId":{"$in":ids}}).projection(fields)
            .await.map_err(|_| STORAGE)?;
        while let Some(row) = rows.try_next().await.map_err(|_| STORAGE)? {
            result.insert(text(&row, "userId").to_owned(), row);
        }
        Ok(result)
    }

    async fn actor(&self, id: &str) -> Result<Document, StatusCode> {
        let parent = text(self.profile, "accountUserId");
        if !parent.is_empty()
            && Directory(self.db)
                .find_by_owner_user_id_and_chat_id(parent, id)
                .await
                .map_err(|_| STORAGE)?
                .is_some_and(|c| c.channel_type == "contact")
        {
            return self
                .db
                .collection::<Document>("users")
                .find_one(doc! {"userId":parent})
                .await
                .map_err(|_| STORAGE)?
                .ok_or(StatusCode::UNAUTHORIZED);
        }
        Ok(self.profile.clone())
    }
    async fn access(&self, chat: &Chat, u: &Document) -> Result<bool, StatusCode> {
        let id = text(u, "userId");
        if id.is_empty() {
            return Ok(false);
        }
        if let Some(check) = self.presentation.restrict
            && !check(self.db, chat, u).await.map_err(|_| STORAGE)?
        {
            return Ok(false);
        }
        if chat.owner_user_id.trim() == id {
            return Ok(true);
        }
        if mapper::support(chat) && admin(u) {
            return Ok(text(u, "workspaceGroupId") == chat.support_base_group_id);
        }
        Ok(chat.member_ids.iter().any(|v| v.trim() == id))
    }
    pub async fn require(&self, id: &str) -> Result<Snapshot, StatusCode> {
        self.resolve_room(id, false).await
    }

    pub(super) async fn resolve_room(&self, id: &str, history: bool) -> Result<Snapshot, StatusCode> {
        Ok(self.room_with_peers(id, history).await?.0)
    }

    async fn direct_peers(&self, chat: &Chat) -> Result<Option<HashMap<String, Document>>, StatusCode> {
        use super::chat_access::blocked;
        if chat.channel_type != "contact" || chat.contact_group {
            return Ok(None);
        }
        let [a, b] = chat.member_ids.as_slice() else { return Ok(None) };
        let peers = self.access_profiles(vec![a, b]).await?;
        if let (Some(first), Some(second)) = (peers.get(a), peers.get(b))
            && (blocked(first, second) || blocked(second, first))
        {
            return Err(StatusCode::NOT_FOUND);
        }
        Ok(Some(peers))
    }

    async fn room_with_peers(
        &self, id: &str, history: bool,
    ) -> Result<(Snapshot, Option<HashMap<String, Document>>), StatusCode> {
        let id = id.trim();
        if id.is_empty() {
            return Err(StatusCode::NOT_FOUND);
        }
        let actor = self.actor(id).await?;
        let user = text(&actor, "userId");
        if user.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let records = Directory(self.db)
            .find_by_chat_id(id)
            .await
            .map_err(|_| STORAGE)?;
        let mut viewer = None;
        for (i, c) in records.iter().enumerate() {
            if !self.access(c, &actor).await? {
                continue;
            }
            if viewer.is_none() || c.owner_user_id == user {
                viewer = Some(i)
            }
            if c.owner_user_id == user {
                break;
            }
        }
        if viewer.is_none() && history {
            let room = self.db.collection::<Chat>(Chat::COLLECTION)
                .find_one(doc!{"id":id,"ownerUserId":user,"archivedAtIso":{"$ne":null}})
                .await.map_err(|_| STORAGE)?
                .filter(|r| crate::common::parse_instant(&r.archived_at_iso).is_some())
                .ok_or(StatusCode::NOT_FOUND)?;
            return Ok((Snapshot { actor, records: vec![room], viewer: 0 }, None));
        }
        let viewer = viewer.ok_or(StatusCode::NOT_FOUND)?;
        let peers = self.direct_peers(&records[viewer]).await?;
        Ok((Snapshot { actor, records, viewer }, peers))
    }

    pub async fn by_id(&self, id: &str) -> Result<Value, StatusCode> {
        let (snapshot, peers) = self.room_with_peers(id, false).await?;
        let chat = snapshot.chat();
        let users = match peers {
            Some(users) => users,
            None => self.profiles(chat.member_ids.iter().map(String::as_str).collect()).await?,
        };
        Ok(mapper::chat(
            chat,
            &users,
            self.presentation.counters.is_some(),
        ))
    }

    pub async fn header(&self, id: &str, known: Option<i64>) -> Result<Value, StatusCode> {
        let id = id.trim();
        if id.is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        let u = self.actor(id).await?;
        let owner = nullable(text(&u, "userId")).ok_or(StatusCode::UNAUTHORIZED)?;
        let chat = Directory(self.db)
            .find_by_owner_user_id_and_chat_id(owner, id)
            .await
            .map_err(|_| STORAGE)?
            .ok_or(StatusCode::NOT_FOUND)?;
        self.direct_peers(&chat).await?;
        Ok(mapper::header(&chat, known, &self.menu(&u)))
    }

    pub async fn contact_profiles(
        &self,
        actor: &str,
        targets: &[&str],
        approved: bool,
    ) -> Result<HashMap<String, Document>, StatusCode> {
        if targets.is_empty()
            || targets.len() > 100
            || targets.contains(&actor)
            || targets.contains(&"")
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        if !approved {
            let Some(saved) = self.presentation.saved_contacts else {
                return Err(StatusCode::FORBIDDEN);
            };
            if !saved(self.db, actor, targets).await.map_err(|_| STORAGE)? {
                return Err(StatusCode::NOT_FOUND);
            }
        }
        let ids: Vec<_> = std::iter::once(actor)
            .chain(targets.iter().copied())
            .collect();
        let users = self.access_profiles(ids.clone()).await?;
        for id in &ids {
            let u = users.get(*id).ok_or(StatusCode::NOT_FOUND)?;
            if !super::chat_access::available_peer(&users[actor], u) {
                return Err(StatusCode::NOT_FOUND);
            }
        }
        Ok(users)
    }

    pub(super) async fn direct_chat(&self, actor: &str, target: &str) -> Result<Option<Chat>, StatusCode> {
        let ids = [actor, target];
        let rows: Vec<Chat> = self.db.collection::<Chat>(Chat::COLLECTION)
            .find(doc!{
                "channelType":"contact", "contactGroup":{"$ne":true}, "archivedAtIso":null,
                "ownerUserId":{"$in":ids.to_vec()}, "memberIds":{"$all":ids.to_vec(),"$size":2}
            })
            .await.map_err(|_| STORAGE)?
            .try_collect().await.map_err(|_| STORAGE)?;
        let shared: std::collections::HashSet<_> = rows.iter()
            .filter(|r| r.owner_user_id == target).map(|r| r.chat_id.as_str()).collect();
        Ok(rows.iter().find(|r| r.owner_user_id == actor && shared.contains(r.chat_id.as_str())).cloned())
    }

    pub async fn contact(&self, target: &str) -> Result<Value, StatusCode> {
        let actor = nullable(text(self.profile, "accountUserId"))
            .unwrap_or_else(|| text(self.profile, "userId"));
        let target = target.trim();
        if actor.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        if target.is_empty() || actor == target {
            return Err(StatusCode::BAD_REQUEST);
        }
        let permission = Permissions(self.db)
            .by_id(&super::pair_id(actor, target))
            .await
            .map_err(|_| STORAGE)?;
        let approved = permission.as_ref().is_some_and(|p| p.status == "approved");
        let mut ids = vec![actor, target];
        let users = self.contact_profiles(actor, &[target], approved).await?;
        if !approved {
            return Err(StatusCode::FORBIDDEN);
        }
        ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        if let Some(room) = self.direct_chat(actor, target).await? {
            return Ok(mapper::chat(&room, &users, self.presentation.counters.is_some()));
        }
        let id = request_room_id(ids[0], ids[1], permission.and_then(|p| p.version), false);
        for (i, owner) in ids.iter().enumerate() {
            let peer = ids[1 - i];
            let other = &users[peer];
            let name = text(other, "name");
            let avatar = nullable(text(other, "initials"))
                .map(str::to_owned)
                .unwrap_or_else(|| message_initials(nullable(name).unwrap_or(peer)));
            let fields = doc! {"id":&id,"ownerUserId":*owner,"channelType":"contact","memberIds":&ids,"title":name,"avatar":avatar,"lastMessage":"","lastSenderId":"","unread":0,"revision":1i64,"dateIso":iso(OffsetDateTime::now_utc())};
            // Reopening never overwrites messages or the owner's unread counter.
            self.db
                .collection::<Document>(Chat::COLLECTION)
                .update_one(
                    doc! {"_id":owner_key(owner,&id)},
                    doc! {"$setOnInsert":fields},
                )
                .upsert(true)
                .await
                .map_err(|_| STORAGE)?;
        }
        self.by_id(&id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::chats;
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}};

    fn room() -> Document {
        doc! {"id":"room","ownerUserId":"b","channelType":"contact","memberIds":["a","b"],"unread":7}
    }

    fn failure() -> Document {
        doc! {"ok":0,"code":2,"errmsg":"read"}
    }

    #[tokio::test]
    async fn direct_room_and_header_recheck_personal_blocks() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"b"};
        let a = doc! {"userId":"a","name":"Alice"};
        let b = profile.clone();
        let chats_row = cursor("chats", vec![room()]);
        for (peers, status) in [
            (cursor("users", vec![a.clone(), doc! {"userId":"b","blockedUserIds":[" a "]}]), StatusCode::NOT_FOUND),
            (cursor("users", vec![doc! {"userId":"a","blockedUserIds":[" b "]}, b.clone()]), StatusCode::NOT_FOUND),
            (failure(), STORAGE),
        ] {
            let mongo = Mongo::new(vec![chats_row.clone(), peers.clone(), chats_row.clone(), peers]).await;
            let service = chats(&mongo, &profile, &redis);
            assert_eq!(service.require("room").await.err(), Some(status));
            assert_eq!(service.header("room", None).await, Err(status));
            assert_eq!(mongo.commands().len(), 4);
        }
        let mongo = Mongo::new(vec![chats_row.clone(), cursor("users", vec![a, b]), chats_row, cursor("users", vec![])]).await;
        let service = chats(&mongo, &profile, &redis);
        let view = service.by_id(" room ").await.unwrap();
        assert_eq!(view["unread"], 7);
        assert_eq!(view["members"][0]["name"], "Alice");
        assert_eq!(service.header("room", Some(1)).await.unwrap()["changed"], false);
        let operations = mongo.commands();
        assert_eq!(operations.len(), 4);
        assert_eq!(text(operations[0].get_document("filter").unwrap(), "id"), "room");
        assert_eq!(operations[1].get_document("projection").unwrap().get_i32("blockedUserIds"), Ok(1));
    }

    #[tokio::test]
    async fn groups_and_support_rooms_do_not_consult_personal_blocks() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"b","blockedUserIds":["a"]};
        for extra in [doc! {"contactGroup":true}, doc! {"memberIds":["b"]}, doc! {"channelType":"event"}] {
            let mut row = room();
            row.extend(extra);
            let rooms = cursor("chats", vec![row]);
            let mongo = Mongo::new(vec![rooms.clone(), rooms]).await;
            let service = chats(&mongo, &profile, &redis);
            assert!(service.require("room").await.is_ok());
            assert_eq!(service.header("room", None).await.unwrap()["unread"], 7);
            assert_eq!(mongo.commands().len(), 2);
        }
        let support = cursor("chats", vec![doc! {"ownerUserId":"a","channelType":"supportCase","supportBaseGroupId":"g"}]);
        for (owner, allowed) in [
            (doc! {"userId":"b"}, false),
            (doc! {"userId":"admin-demo-ava","workspaceGroupId":"other"}, false),
            (doc! {"userId":"admin-demo-noel","workspaceGroupId":"g"}, true),
            (doc! {"userId":"b","workspaceGroupId":"g","hostTier":"ADMIN"}, true),
            (doc! {"userId":"b","workspaceGroupId":"g","statusText":"Admin Workspace"}, true),
        ] {
            let mongo = Mongo::new(vec![support.clone()]).await;
            assert_eq!(chats(&mongo, &owner, &redis).require("room").await.is_ok(), allowed);
            assert_eq!(mongo.commands().len(), 1);
        }
    }

    #[tokio::test]
    async fn prefers_owner_copy_and_limits_archived_rooms_to_history() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"b"};
        let member = doc! {"ownerUserId":"a","channelType":"event","memberIds":["a"," b "]};
        let mine = doc! {"ownerUserId":"b","channelType":"event","memberIds":["b"]};
        let missing = cursor("chats", vec![]);
        let archive = |stamp| cursor("chats", vec![doc! {"ownerUserId":"b","archivedAtIso":stamp}]);
        let mongo = Mongo::new(vec![
            cursor("chats", vec![member.clone(), member.clone(), mine]), cursor("users", vec![owner.clone()]),
            cursor("chats", vec![member]), missing.clone(), missing.clone(), archive("bad"),
            missing, archive("2026-01-03T08:00:00Z"),
        ]).await;
        let service = chats(&mongo, &owner, &redis);
        assert_eq!(service.by_id("room").await.unwrap()["memberIds"], serde_json::json!(["b"]));
        assert_eq!(service.require("room").await.unwrap().chat().owner_user_id, "a");
        assert_eq!(service.require("room").await.err(), Some(StatusCode::NOT_FOUND));
        assert_eq!(service.resolve_room("room", true).await.err(), Some(StatusCode::NOT_FOUND));
        assert_eq!(service.resolve_room("room", true).await.unwrap().chat().archived_at_iso, "2026-01-03T08:00:00Z");
        assert_eq!(mongo.commands().len(), 8);
    }

    #[tokio::test]
    async fn rejects_invalid_actors_and_reports_room_lookup_failures() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {};
        let mongo = Mongo::new(vec![]).await;
        let service = chats(&mongo, &profile, &redis);
        assert_eq!(service.require(" ").await.err(), Some(StatusCode::NOT_FOUND));
        assert_eq!(service.require("room").await.err(), Some(StatusCode::UNAUTHORIZED));
        assert_eq!(service.header(" ", None).await, Err(StatusCode::BAD_REQUEST));
        assert_eq!(service.header("room", None).await, Err(StatusCode::UNAUTHORIZED));
        assert!(mongo.commands().is_empty());

        let owner = doc! {"userId":"b"};
        let mongo = Mongo::new(vec![failure(), failure(), cursor("chats", vec![])]).await;
        let service = chats(&mongo, &owner, &redis);
        assert_eq!(service.require("room").await.err(), Some(STORAGE));
        assert_eq!(service.header("room", None).await, Err(STORAGE));
        assert_eq!(service.header("room", None).await, Err(StatusCode::NOT_FOUND));
        assert_eq!(mongo.commands().len(), 3);
    }
}
