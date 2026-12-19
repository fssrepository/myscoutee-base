use crate::{
    common::bootstrap::Error,
    domain::{
        chat::{mapper::chat::text, media_visibility, pair_id, service::chat::Chats},
        media::{public_key, storage_segment, valid_key},
    },
};
use futures_util::future::BoxFuture;
use mongodb::{
    Database,
    bson::{Document, doc},
};

pub type Resources = for<'a> fn(
    &'a Database,
    &'a Document,
    &'a [String],
) -> BoxFuture<'a, Result<Option<bool>, Error>>;
pub async fn visible(
    db: &Database,
    visibility: &str,
    owner: &str,
    viewer: &str,
) -> Result<bool, Error> {
    if viewer == owner {
        return Ok(true);
    }
    match visibility.trim().to_ascii_lowercase().as_str() {
        "public" | "" => Ok(true),
        "friends only" if !owner.is_empty() && !viewer.is_empty() => Ok(db
            .collection::<Document>("userFriendships")
            .find_one(doc! {"_id":pair_id(owner,viewer)})
            .projection(doc! {"_id":1})
            .await?
            .is_some()),
        _ => Ok(false),
    }
}
pub fn variant_urls(key: &str) -> Vec<String> {
    let mut keys = vec![key.to_string()];
    if key
        .strip_prefix("private/")
        .unwrap_or(key)
        .starts_with("images/")
        && let Some((group, _)) = key.rsplit_once('/')
    {
        for name in ["original", "small.webp", "medium.webp", "large.webp"] {
            keys.push(format!("{group}/{name}"))
        }
    }
    let mut urls = Vec::new();
    for k in keys {
        let encoded = crate::domain::media::encoded_key(&k);
        for prefix in [
            "/api/media/private?key=",
            "/media/private?key=",
            "/media/public?key=",
            "/api/media/public?key=",
        ] {
            urls.push(format!("{prefix}{encoded}"));
        }
    }
    urls
}
pub async fn can_read(
    c: &Chats<'_>,
    key: &str,
    resources: Option<Resources>,
) -> Result<bool, Error> {
    let viewer = text(c.profile, "userId");
    if viewer.is_empty() || !valid_key(key) {
        return Ok(false);
    }
    if public_key(key) {
        return Ok(true);
    }
    let parts: Vec<_> = key
        .strip_prefix("private/")
        .unwrap_or(key)
        .split('/')
        .collect();
    if parts.len() < 4 || !matches!(parts[0], "images" | "documents" | "audio") {
        return Ok(false);
    }
    let (owner, entity) = (parts[1], parts[2]);
    if storage_segment(viewer) == owner {
        return Ok(true);
    }
    if parts[0] == "images" && (owner == entity || entity == "profile-onboarding") {
        let Some(profile) =
            c.db.collection::<Document>("users")
                .find_one(doc! {"userId":owner})
                .projection(doc! {"profileStatus":1})
                .await?
        else {
            return Ok(false);
        };
        let status = text(&profile, "profileStatus");
        if status.is_empty() {
            return Ok(false);
        }
        return visible(c.db, status, owner, viewer).await;
    }
    let urls = variant_urls(key);
    if let Some(check) = resources
        && let Some(ok) = check(c.db, c.profile, &urls).await?
    {
        return Ok(ok);
    }
    for row in media_visibility(c.db, &urls).await? {
        if !row.deleted_at_iso.trim().is_empty() {
            continue;
        }
        match c.require(&row.chat_id).await {
            Ok(_) => return Ok(true),
            Err(status) if status.is_server_error() => {
                return Err("chat authorization unavailable".into());
            }
            _ => (),
        }
    }
    Ok(false)
}
