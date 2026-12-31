use crate::domain::chat::{Change, ContactChatAccess};
use crate::{common::bootstrap::Error, common::mongo_id};
use futures_util::TryStreamExt;
use mongodb::{
    Collection, Database,
    bson::doc,
    error::{ErrorKind, WriteFailure},
};
pub fn pair_id(first: &str, second: &str) -> String {
    let (left, right) = if first.encode_utf16().lt(second.encode_utf16()) {
        (first, second)
    } else {
        (second, first)
    };
    format!("{}:{left}{right}", left.encode_utf16().count())
}
pub struct Permissions<'a>(pub &'a Database);
impl Permissions<'_> {
    fn collection(&self) -> Collection<ContactChatAccess> {
        self.0.collection(ContactChatAccess::COLLECTION)
    }
    pub async fn for_user(&self, user: &str) -> mongodb::error::Result<Vec<ContactChatAccess>> {
        self.collection()
            .find(doc! {"$or":[{"leftUserId":user},{"rightUserId":user}]})
            .await?
            .try_collect()
            .await
    }
    pub async fn by_id(&self, id: &str) -> mongodb::error::Result<Option<ContactChatAccess>> {
        self.collection()
            .find_one(doc! {"_id":mongo_id::value(id)})
            .await
    }
    pub async fn approved(&self, first: &str, second: &str) -> mongodb::error::Result<bool> {
        Ok(self
            .by_id(&pair_id(first, second))
            .await?
            .is_some_and(|v| v.status == "approved"))
    }
    pub async fn save(&self, v: Change) -> Result<ContactChatAccess, Error> {
        let next = match v.version {
            None => 0,
            Some(n) => n.checked_add(1).ok_or("permission version overflow")?,
        };
        let draft = ContactChatAccess {
            id: v.id,
            left_user_id: v.left_user_id,
            right_user_id: v.right_user_id,
            requested_by: v.requested_by,
            status: v.status,
            requested_at_iso: v.requested_at_iso,
            decided_at_iso: v.decided_at_iso,
            version: Some(next),
            ..Default::default()
        };
        let c = self.collection();
        let written = if let Some(old) = v.version {
            c.replace_one(
                doc! {"_id":mongo_id::value(&draft.id),"version":old},
                &draft,
            )
            .await
            .map(|r| r.matched_count == 1)
        } else {
            c.insert_one(&draft).await.map(|_| true)
        };
        match written {
            Ok(true) => return Ok(draft),
            Ok(false) => {}
            Err(e) if matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000) =>
                {}
            Err(e) => return Err(e.into()),
        }
        if self.by_id(&draft.id).await?.as_ref() == Some(&draft) {
            return Ok(draft);
        }
        Err("contact permission was modified concurrently".into())
    }
}
