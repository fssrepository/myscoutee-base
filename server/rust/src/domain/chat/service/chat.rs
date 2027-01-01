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
            && self.db.collection::<Chat>(Chat::COLLECTION)
                .find_one(doc! {"ownerUserId":parent, "id":id, "channelType":"contact"})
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
        use crate::domain::chat::mapper::chat::blocked;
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
            let mut room = self.db.collection::<Chat>(Chat::COLLECTION)
                .find_one(doc!{"id":id,"ownerUserId":user,"archivedAtIso":{"$ne":null}})
                .await.map_err(|_| STORAGE)?
                .filter(|r| crate::common::parse_instant(&r.archived_at_iso).is_some())
                .ok_or(StatusCode::NOT_FOUND)?;
            if room.owner_user_id != user || !self.access(&room, &actor).await? {
                return Err(StatusCode::NOT_FOUND);
            }
            room.member_ids.clear();
            return Ok((Snapshot { actor, records: vec![room], viewer: 0 }, None));
        }
        let viewer = viewer.ok_or(StatusCode::NOT_FOUND)?;
        let peers = self.direct_peers(&records[viewer]).await?;
        Ok((Snapshot { actor, records, viewer }, peers))
    }

    fn resolve_notice(row: &mut Chat, person: Option<&Document>, viewer: &Document) {
        row.last_message = crate::domain::chat::mapper::chat_message::notice_text(
            &row.last_message, &row.last_subject_user_id, person, Some(viewer), &row.member_ids,
        );
    }

    pub(super) fn visible_chat(
        row: &Chat, profiles: &HashMap<String, Document>, viewer: &Document, extended: bool,
    ) -> Value {
        use crate::domain::chat::mapper::chat::blocked;
        let hidden = |id: &str| profiles.get(id.trim())
            .is_some_and(|peer| blocked(viewer, peer) || blocked(peer, viewer));
        let mut visible = row.clone();
        Self::resolve_notice(&mut visible, profiles.get(row.last_subject_user_id.trim()), viewer);
        visible.member_ids.retain(|id| !hidden(id));
        if visible.member_ids.len() != row.member_ids.len() && row.channel_type == "contact" {
            visible.title.clear();
            visible.avatar.clear();
        }
        if hidden(&row.last_sender_id) {
            visible.last_sender_id.clear();
        }
        if row.owner_user_id != text(viewer, "userId") {
            visible.invited_by_user_id.clear();
        }
        mapper::chat(&visible, profiles, extended)
    }

    pub async fn by_id(&self, id: &str) -> Result<Value, StatusCode> {
        let (snapshot, peers) = self.room_with_peers(id, false).await?;
        let chat = snapshot.chat();
        let users = match peers {
            Some(users) => users,
            None => self.access_profiles(chat.member_ids.iter().map(String::as_str)
                .chain([chat.last_sender_id.as_str(), chat.last_subject_user_id.as_str()]).collect()).await?,
        };
        Ok(Self::visible_chat(chat, &users, &snapshot.actor, self.presentation.counters.is_some()))
    }

    pub async fn header(&self, id: &str, known: Option<i64>) -> Result<Value, StatusCode> {
        let id = id.trim();
        if id.is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        let u = self.actor(id).await?;
        let owner = nullable(text(&u, "userId")).ok_or(StatusCode::UNAUTHORIZED)?;
        let mut chat = Directory(self.db)
            .find_by_owner_user_id_and_chat_id(owner, id)
            .await
            .map_err(|_| STORAGE)?
            .ok_or(StatusCode::NOT_FOUND)?;
        let peers = self.direct_peers(&chat).await?;
        let sender = chat.last_sender_id.trim();
        if peers.is_none() && !sender.is_empty() && sender != owner {
            let hidden = crate::domain::accounts::profile_strings(&u, "blockedUserIds");
            if hidden.iter().any(|id| id == sender) || self.db.collection::<Document>("users")
                .find_one(doc! {"userId":sender,"blockedUserIds":{"$ne":owner}})
                .projection(doc! {"_id":1}).await.map_err(|_| STORAGE)?.is_none()
            {
                chat.last_sender_id.clear();
            }
        }
        let subject = chat.last_subject_user_id.trim();
        if !subject.is_empty() {
            let subjects = match peers {
                Some(users) => users,
                None => self.access_profiles(vec![subject]).await?,
            };
            let person = subjects.get(subject);
            Self::resolve_notice(&mut chat, person, &u);
        }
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
            return self.by_id(&room.chat_id).await;
        }
        let id = request_room_id(ids[0], ids[1], permission.and_then(|p| p.version), false);
        let now = iso(OffsetDateTime::now_utc());
        for (i, owner) in ids.iter().enumerate() {
            let peer = ids[1 - i];
            let other = &users[peer];
            let name = text(other, "name");
            let avatar = nullable(text(other, "initials"))
                .map(str::to_owned)
                .unwrap_or_else(|| message_initials(nullable(name).unwrap_or(peer)));
            let fields = doc! {"id":&id,"ownerUserId":*owner,"channelType":"contact","memberIds":&ids,"title":name,"avatar":avatar,"lastMessage":"","lastSenderId":"","unread":0,"revision":1i64,"dateIso":&now};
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
        for mut room in [
            doc! {"channelType":" SupportCASE "}, doc! {"supportCase":{}}, doc! {"id":"c-support-admin-42"},
        ] {
            room.extend(doc! {"ownerUserId":"a","supportBaseGroupId":"g","memberIds":[" b "]});
            let mongo = Mongo::new(vec![cursor("chats", vec![room.clone()]), cursor("chats", vec![room])]).await;
            let member = doc! {"userId":"b"};
            let admin = doc! {"userId":"b","hostTier":"Admin","workspaceGroupId":"foreign"};
            assert!(chats(&mongo, &member, &redis).require("room").await.is_ok());
            assert_eq!(chats(&mongo, &admin, &redis).require("room").await.err(), Some(StatusCode::NOT_FOUND));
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
    async fn personal_blocks_hide_group_labels_members_and_header_senders_in_both_directions() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let room = doc! {"id":"r","ownerUserId":"me","channelType":"contact","contactGroup":true,
            "memberIds":["me","bob","c"],"avatar":"B","title":"Bob","lastSenderId":"bob",
            "invitedByUserId":"bob","lastMessage":"hello"};
        for incoming in [true, false] {
            let mut me = doc! {"userId":"me"};
            let mut bob = doc! {"userId":"bob"};
            if incoming { bob.insert("blockedUserIds", vec!["me"]); }
            else { me.insert("blockedUserIds", vec!["bob"]); }
            let rows = cursor("chats",vec![room.clone()]);
            let profiles = cursor("users",vec![me.clone(), bob, doc! {"userId":"c"}]);
            let mut replies = vec![rows.clone(),profiles.clone(),rows.clone(),profiles,rows];
            if incoming { replies.push(cursor("users",vec![])); }
            let mongo = Mongo::new(replies).await;
            let service = chats(&mongo,&me,&redis);
            let page = service.page(Default::default()).await.unwrap();
            let item = &page["items"][0];
            assert_eq!(item["memberIds"], serde_json::json!(["me","c"]));
            assert_eq!(item["members"].as_array().unwrap().len(), 2);
            for key in ["lastSenderId","title","avatar"] { assert_eq!(item[key], ""); }
            assert!(item.get("invitedByUserId").is_none());
            assert_eq!(item["lastMessage"], "hello");
            assert_eq!(&service.by_id("r").await.unwrap(), item);
            let header = service.header("r",None).await.unwrap();
            assert!(header["lastSenderId"].is_null());
            assert_eq!(header["lastMessage"], "hello");
            let cmds = mongo.commands();
            assert_eq!(cmds[1].get_document("projection").unwrap().get_i32("blockedUserIds"), Ok(1));
            if incoming {
                assert_eq!(cmds[5].get_document("filter").unwrap(), &doc! {"userId":"bob","blockedUserIds":{"$ne":"me"}});
            } else { assert_eq!(cmds.len(),5); }
        }
    }

    #[tokio::test]
    async fn default_profiles_omit_block_lists_and_deduplicate_members() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let viewer = doc! {"userId":"me"};
        let mongo = Mongo::new(vec![cursor("users", vec![doc! {"userId":"a","name":"Alex"}])]).await;
        let users = chats(&mongo, &viewer, &redis).profiles(vec!["a","","a"]).await.unwrap();
        assert_eq!(text(&users["a"], "name"), "Alex");
        let calls = mongo.commands();
        assert_eq!(calls[0].get_document("filter").unwrap(), &doc! {"userId":{"$in":["a"]}});
        let fields = calls[0].get_document("projection").unwrap();
        assert_eq!(fields.get_i32("name"), Ok(1));
        assert!(!fields.contains_key("blockedUserIds"));
    }

    #[tokio::test]
    async fn member_notice_visibility_uses_original_members_for_detail_and_header() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let viewer = doc! {"userId":"me"};
        let blocked = doc! {"userId":"a","name":"Alex","blockedUserIds":["me"]};
        let visible = doc! {"userId":"a","name":" Alex "};
        for (members, people, name) in [
            (vec!["me","a"], vec![blocked.clone()], "Alex"),
            (vec!["me"], vec![blocked.clone()], "A member"),
            (vec!["a"], vec![blocked], "A member"),
            (vec!["me"], vec![visible.clone()], "Alex"),
            (vec!["me"], vec![doc! {"userId":"a","name":"Alex","status":"d"}], "A member"),
            (vec!["me"], vec![doc! {"userId":"a","name":"Alex","profileStatus":"DELETED"}], "A member"),
            (vec!["me"], vec![doc! {"userId":"a"}], "A member"),
            (vec!["me"], vec![], "A member"),
        ] {
            let room = cursor("chats",vec![doc! {"id":"r","ownerUserId":"me","memberIds":members,
                "channelType":"event","lastSubjectUserId":"a","lastMessage":"joined."}]);
            let subjects = cursor("users", people);
            let mongo = Mongo::new(vec![room.clone(), subjects.clone(), room, subjects]).await;
            let service = chats(&mongo, &viewer, &redis);
            for item in [service.by_id("r").await.unwrap(), service.header("r", None).await.unwrap()] {
                assert_eq!(item["lastMessage"], format!("{name} joined."));
                assert!(item.get("lastSubjectUserId").is_none());
            }
            for cmd in mongo.commands().iter().skip(1).step_by(2) {
                let ids = cmd.get_document("filter").unwrap().get_document("userId").unwrap();
                assert!(ids.get_array("$in").unwrap().iter().any(|id| id.as_str() == Some("a")));
            }
        }
        let blocking = doc! {"userId":"me","blockedUserIds":["a"]};
        let mongo = Mongo::new(vec![
            cursor("chats",vec![doc! {"id":"r","ownerUserId":"me","memberIds":["me"],
                "lastSubjectUserId":"a","lastMessage":"joined."}]),
            cursor("users",vec![visible.clone()]),
        ]).await;
        let item = chats(&mongo, &blocking, &redis).header("r", None).await.unwrap();
        assert_eq!(item["lastMessage"], "A member joined.");
        let mut direct = room();
        direct.insert("lastSubjectUserId", "a");
        direct.insert("lastMessage", "joined.");
        let mongo = Mongo::new(vec![cursor("chats", vec![direct]), cursor("users", vec![visible])]).await;
        let owner = doc! {"userId":"b"};
        assert_eq!(chats(&mongo, &owner, &redis).header("room", None).await.unwrap()["lastMessage"], "Alex joined.");
        assert_eq!(mongo.commands().len(), 2);
    }

    #[tokio::test]
    async fn header_checks_external_senders_but_skips_self_and_keeps_event_titles() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let me = doc! {"userId":"me"};
        let row = |sender| cursor("chats",vec![doc! {"ownerUserId":"me","lastSenderId":sender}]);
        let mongo = Mongo::new(vec![
            row("me"), row("bob"),cursor("users",vec![doc! {"_id":1}]),row("bob"),failure(),
            cursor("chats",vec![doc! {"ownerUserId":"bob","memberIds":["bob","me","c"],"channelType":"event",
                "title":"Team","invitedByUserId":"c","lastSenderId":"old"}]),
            cursor("users",vec![doc! {"userId":"bob","blockedUserIds":["me"]},doc! {"userId":"old","blockedUserIds":["me"]}]),
        ]).await;
        let service = chats(&mongo,&me,&redis);
        for id in ["me","bob"] { assert_eq!(service.header("r",None).await.unwrap()["lastSenderId"], id); }
        assert_eq!(service.header("r",None).await, Err(STORAGE));
        let item = service.by_id("r").await.unwrap();
        assert_eq!(item["title"], "Team");
        assert_eq!(item["lastSenderId"], "");
        assert!(item.get("invitedByUserId").is_none());
        let cmds = mongo.commands();
        assert_eq!(cmds[6].get_document("filter").unwrap(), &doc! {"userId":{"$in":["bob","me","c","old"]}});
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
    async fn archived_contact_uses_account_and_checks_restrictions_before_hiding_members() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"child","accountUserId":"b"};
        let owner = doc! {"userId":"b"};
        let mut archive = room();
        archive.insert("archivedAtIso", "2026-01-03T08:00:00Z");
        for (allowed, archived_owner) in [(true, "b"), (false, "b"), (true, "a")] {
            let mut row = archive.clone();
            row.insert("ownerUserId", archived_owner);
            let mongo = Mongo::new(vec![
                cursor("chats", vec![archive.clone()]), cursor("users", vec![owner.clone()]),
                cursor("chats", vec![]), cursor("chats", vec![row]),
            ]).await;
            let mut service = chats(&mongo, &profile, &redis);
            if !allowed {
                service.presentation.restrict = Some(|_, room, _| Box::pin(async move {
                    assert_eq!(room.member_ids.len(), 2);
                    Ok(false)
                }));
            }
            let result = service.resolve_room("room", true).await;
            if allowed && archived_owner == "b" {
                let snapshot = result.unwrap();
                assert_eq!(snapshot.actor, owner);
                assert!(snapshot.chat().member_ids.is_empty());
            } else {
                assert_eq!(result.err(), Some(StatusCode::NOT_FOUND));
            }
            let commands = mongo.commands();
            assert_eq!(commands[0].get_document("filter").unwrap(),
                &doc! {"ownerUserId":"b","id":"room","channelType":"contact"});
            assert_eq!(commands[3].get_document("filter").unwrap().get_str("ownerUserId").unwrap(), "b");
        }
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

    fn approval() -> Document {
        cursor("chatAccess", vec![doc! {"_id":"1:ab","status":"approved","version":3}])
    }

    fn people() -> Document {
        cursor("users", vec![doc! {"userId":"a","name":"🌍anna Test"}, doc! {"userId":"b","name":"🌍b"}])
    }

    #[tokio::test]
    async fn reopens_only_shared_rooms_and_preserves_messages_and_unread() {
        use super::super::test_support::{update, updated};
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"b"};
        for shared in [true, false] {
            let id = if shared { "room" } else { "c-contact-YQpi.3" };
            let mut other = room();
            other.insert("ownerUserId", "a");
            if !shared {
                other.insert("id", "other");
            }
            let mut mine = room();
            mine.insert("unread", 1);
            let mut latest = room();
            latest.insert("id", id);
            latest.insert("lastMessage", "latest");
            let mut replies = vec![approval(), people(), cursor("chats", vec![other, mine])];
            if !shared {
                replies.extend([updated(), updated()]);
            }
            replies.extend([cursor("chats", vec![latest]), people()]);
            let mongo = Mongo::new(replies).await;
            let result = chats(&mongo, &owner, &redis).contact(" a ").await.unwrap();
            assert_eq!(result["unread"], 7);
            assert_eq!(result["lastMessage"], "latest");
            assert_eq!(result["id"], id);
            let calls = mongo.commands();
            assert_eq!(calls.len(), if shared { 5 } else { 7 });
            assert_eq!(calls[0].get_document("filter").unwrap(), &doc! {"_id":"1:ab"});
            if shared {
                continue;
            }
            for (index, actor, avatar) in [(3, "a", "🌍B"), (4, "b", "🌍T")] {
                let op = update(&calls[index]);
                assert!(op.get_bool("upsert").unwrap());
                assert_eq!(op.get_document("q").unwrap(), &doc! {"_id":owner_key(actor, id)});
                let change = op.get_document("u").unwrap();
                assert_eq!(change.len(), 1);
                let fields = change.get_document("$setOnInsert").unwrap();
                assert_eq!(text(fields, "ownerUserId"), actor);
                assert_eq!(text(fields, "avatar"), avatar);
                assert_eq!(text(fields, "id"), id);
            }
        }
        let shared = cursor("chats", vec![room(), doc! {"id":"room","ownerUserId":"a"}]);
        let blocked = cursor("users", vec![doc! {"userId":"a","blockedUserIds":["b"]}, owner.clone()]);
        let mongo = Mongo::new(vec![approval(), people(), shared, cursor("chats", vec![room()]), blocked]).await;
        assert_eq!(chats(&mongo, &owner, &redis).contact("a").await, Err(StatusCode::NOT_FOUND));
        assert_eq!(mongo.commands().len(), 5);
    }

    #[tokio::test]
    async fn contact_checks_permission_visibility_and_storage_failures() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"b"};
        let empty = cursor("chats", vec![]);
        for (replies, status) in [
            (vec![failure()], STORAGE),
            (vec![cursor("chatAccess", vec![])], StatusCode::FORBIDDEN),
            (vec![approval(), failure()], STORAGE),
            (vec![approval(), cursor("users", vec![])], StatusCode::NOT_FOUND),
            (vec![approval(), cursor("users", vec![owner.clone(), doc! {"userId":"a","workspaceGroupId":"other"}])], StatusCode::NOT_FOUND),
            (vec![approval(), people(), failure()], STORAGE),
            (vec![approval(), people(), empty.clone(), failure()], STORAGE),
            (vec![approval(), people(), empty, super::super::test_support::updated(), failure()], STORAGE),
        ] {
            let size = replies.len();
            let mongo = Mongo::new(replies).await;
            assert_eq!(chats(&mongo, &owner, &redis).contact("a").await, Err(status));
            assert_eq!(mongo.commands().len(), size);
        }
        let mongo = Mongo::new(vec![]).await;
        let service = chats(&mongo, &owner, &redis);
        for id in ["", " b "] {
            assert_eq!(service.contact(id).await, Err(StatusCode::BAD_REQUEST));
        }
        assert_eq!(chats(&mongo, &doc! {}, &redis).contact("a").await, Err(StatusCode::UNAUTHORIZED));
        for targets in [vec![], vec!["a"; 101], vec!["b"], vec![""]] {
            assert_eq!(service.contact_profiles("b", &targets, true).await, Err(StatusCode::BAD_REQUEST));
        }
        assert!(mongo.commands().is_empty());
    }

    #[tokio::test]
    async fn saved_contacts_never_replace_direct_approval() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"b"};
        for saved in [true, false] {
            let mut replies = vec![cursor("chatAccess", vec![doc! {"status":"pending"}])];
            if saved {
                replies.push(people());
            }
            let mongo = Mongo::new(replies).await;
            let mut service = chats(&mongo, &owner, &redis);
            service.presentation.saved_contacts = Some(if saved {
                |_, _, _| Box::pin(async { Ok(true) })
            } else {
                |_, _, _| Box::pin(async { Ok(false) })
            });
            let expected = if saved { StatusCode::FORBIDDEN } else { StatusCode::NOT_FOUND };
            assert_eq!(service.contact("a").await, Err(expected));
            assert_eq!(mongo.commands().len(), if saved { 2 } else { 1 });
        }
    }

    #[tokio::test]
    async fn resolves_account_before_applying_room_restrictions() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"child","accountUserId":"b"};
        let owner = doc! {"userId":"b"};
        let event = doc! {"id":"event","ownerUserId":"child","channelType":"event"};
        let parent_copy = cursor("chats", vec![room()]);
        let mongo = Mongo::new(vec![
            parent_copy.clone(), cursor("users", vec![owner.clone()]), parent_copy, people(),
            cursor("chats", vec![event.clone()]), cursor("chats", vec![event.clone()]),
            cursor("chats", vec![]), cursor("chats", vec![event]),
        ]).await;
        let mut service = chats(&mongo, &profile, &redis);
        service.presentation.restrict = Some(|_, _, _| Box::pin(async { Ok(true) }));
        assert_eq!(service.require("room").await.unwrap().actor, owner);
        assert_eq!(service.require("event").await.unwrap().actor, profile);
        service.presentation.restrict = Some(|_, _, _| Box::pin(async { Ok(false) }));
        assert_eq!(service.require("event").await.err(), Some(StatusCode::NOT_FOUND));
        assert!(!service.access(&Chat::default(), &doc! {}).await.unwrap());
        assert!(service.profiles(vec![]).await.unwrap().is_empty());
        assert_eq!(mongo.commands().len(), 8);
    }

    #[tokio::test]
    async fn legacy_room_id_and_parent_profile_failures() {
        assert_eq!(request_room_id("a", "b", None, false), "c-contact-YQpi");
        assert_eq!(request_room_id("a", "b", Some(2), true), "c-contact-YQpi.3");
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"child","accountUserId":"b"};
        let parent_copy = cursor("chats", vec![room()]);
        for (replies, status) in [
            (vec![failure()], STORAGE),
            (vec![parent_copy.clone(), failure()], STORAGE),
            (vec![parent_copy, cursor("users", vec![])], StatusCode::UNAUTHORIZED),
        ] {
            let expected = replies.len();
            let mongo = Mongo::new(replies).await;
            assert_eq!(chats(&mongo, &profile, &redis).require("room").await.err(), Some(status));
            assert_eq!(mongo.commands().len(), expected);
        }
    }
}
