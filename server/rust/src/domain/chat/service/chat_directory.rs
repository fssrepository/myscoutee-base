use crate::{
    common::bootstrap::Error,
    domain::chat::{Chat, ChatDirectory},
};
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{Document, doc},
};
use std::collections::BTreeMap;

pub struct Directory<'a>(pub &'a Database);
impl ChatDirectory for Directory<'_> {
    async fn unread_version(&self, owner: &str) -> Result<String, Error> {
        let row = self
            .0
            .collection::<Document>(Chat::COLLECTION)
            .find_one(doc! {"ownerUserId":owner,"unread":{"$gt":0},"lastSenderId":{"$ne":owner}})
            .projection(doc! {"dateIso":1})
            .sort(doc! {"dateIso":-1})
            .await?;
        Ok(row
            .as_ref()
            .and_then(|r| r.get_str("dateIso").ok())
            .unwrap_or_default()
            .into())
    }
    async fn find_by_owner_user_id_and_chat_id(
        &self,
        owner: &str,
        id: &str,
    ) -> Result<Option<Chat>, Error> {
        Ok(self
            .0
            .collection::<Chat>(Chat::COLLECTION)
            .find_one(doc! {"ownerUserId":owner,"id":id,"archivedAtIso":null})
            .await?)
    }
    async fn find_by_chat_id(&self, id: &str) -> Result<Vec<Chat>, Error> {
        Ok(self
            .0
            .collection::<Chat>(Chat::COLLECTION)
            .find(doc! {"id":id,"archivedAtIso":null})
            .await?
            .try_collect()
            .await?)
    }
    async fn support_case_counts(&self, group: &str) -> Result<BTreeMap<String, i32>, Error> {
        let mut rows=self.0.collection::<Document>(Chat::COLLECTION).aggregate(vec![
 doc!{"$match":{"channelType":{"$in":["appSupport","supportCase"]},"supportCase.status":{"$in":["pending","warned","picked","solved","blocked"]},"supportBaseGroupId":(!group.is_empty()).then_some(group),"id":{"$type":"string","$ne":""}}},
 doc!{"$group":{"_id":"$id","status":{"$first":"$supportCase.status"}}},
 doc!{"$group":{"_id":"$status","count":{"$sum":1}}}
 ]).await?;
        let mut result = BTreeMap::new();
        while let Some(row) = rows.try_next().await? {
            result.insert(
                row.get_str("_id")?.trim().to_owned(),
                row.get_i32("count")?.max(0),
            );
        }
        Ok(result)
    }
}
