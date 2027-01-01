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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};
    use mongodb::bson::Document;

    #[test]
    fn pair_keys_match_java_utf16_order_and_length() {
        for (a, b, key) in [
            ("sender", "viewer", "6:senderviewer"), ("a", "bc", "1:abc"), ("ab", "c", "2:abc"),
            ("Éva", "Őrs", "3:ÉvaŐrs"), ("😀", "\u{e000}", "2:😀\u{e000}"), ("a😀", "b", "3:a😀b"),
        ] {
            assert_eq!(pair_id(a, b), key);
            assert_eq!(pair_id(b, a), key);
        }
    }

    fn change(status: &str, version: Option<i64>) -> Change {
        Change {
            id: pair_id("b", "a"), left_user_id: "a".into(), right_user_id: "b".into(),
            requested_by: "a".into(), status: status.into(), requested_at_iso: "sent".into(),
            version, ..Default::default()
        }
    }

    fn row(status: &str, version: i64) -> Document {
        doc! {"_id":"1:ab","leftUserId":"a","rightUserId":"b","requestedBy":"a",
              "requestedAtIso":"sent","status":status,"version":version}
    }

    fn written(n: i32) -> Document {
        doc! {"ok":1,"n":n,"nModified":n}
    }

    fn failure(code: i32) -> Document {
        doc! {"ok":1,"n":0,"writeErrors":[{"index":0,"code":code,"errmsg":"write error"}]}
    }

    #[tokio::test]
    async fn save_only_accepts_identical_retries_and_checks_versions_before_writing() {
        let saved = |status, version| cursor("chatAccess", vec![row(status, version)]);
        let mongo = Mongo::new(vec![
            written(1), failure(11000), saved("pending", 0), written(1),
            written(0), saved("approved", 1), written(0), saved("rejected", 1),
            written(0), saved("approved", 2), failure(121),
        ]).await;
        let permissions = Permissions(&mongo.db);
        let pending = change("pending", None);
        let decision = change("approved", Some(0));
        for _ in 0..2 {
            assert_eq!(permissions.save(pending.clone()).await.unwrap().version, Some(0));
        }
        for _ in 0..2 {
            assert_eq!(permissions.save(decision.clone()).await.unwrap().version, Some(1));
        }
        for _ in 0..2 {
            assert!(permissions.save(decision.clone()).await.err().unwrap().to_string().contains("concurrently"));
        }
        assert!(permissions.save(pending).await.is_err());
        assert!(permissions.save(change("approved", Some(i64::MAX))).await.is_err());
        let commands = mongo.commands();
        assert_eq!(commands.len(), 11);
        let update = commands[3].get_array("updates").unwrap()[0].as_document().unwrap();
        assert_eq!(update.get_document("q").unwrap(), &doc! {"_id":"1:ab","version":0_i64});
        assert_eq!(update.get_document("u").unwrap().get_i64("version").unwrap(), 1);
    }

    #[tokio::test]
    async fn only_an_approved_permission_grants_access() {
        let mongo = Mongo::new(vec![
            cursor("chatAccess", vec![row("approved", 1)]),
            cursor("chatAccess", vec![row("pending", 0)]), cursor("chatAccess", vec![]),
            cursor("chatAccess", vec![row("pending", 0), row("approved", 1)]),
        ]).await;
        let permissions = Permissions(&mongo.db);
        assert!(permissions.approved("b", "a").await.unwrap());
        assert!(!permissions.approved("a", "b").await.unwrap());
        assert!(!permissions.approved("a", "b").await.unwrap());
        assert_eq!(permissions.for_user("a").await.unwrap().len(), 2);
        let commands = mongo.commands();
        assert_eq!(commands[0].get_document("filter").unwrap(), &doc! {"_id":"1:ab"});
        assert_eq!(commands[3].get_document("filter").unwrap(),
            &doc! {"$or":[{"leftUserId":"a"},{"rightUserId":"a"}]});
    }
}
