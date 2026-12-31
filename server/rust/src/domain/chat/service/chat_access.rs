use super::{
    chat::Chats,
    chat_page::{PageQuery, page},
    contact_permission::Permissions,
};
use crate::{
    common::sortable_date,
    domain::{
        accounts::{count, profile_strings},
        chat::mapper::chat::text,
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
        room: Option<crate::domain::chat::Chat>,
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
        let mut records = Vec::new();
        for (r, peer_id) in rows.iter().zip(peers) {
            let Some(peer) = users.get(peer_id).filter(|p| {
                !excluded.contains(peer_id)
                    && visible_profile(self.profile, p)
                    && !blocked(p, self.profile)
            }) else {
                continue;
            };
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
