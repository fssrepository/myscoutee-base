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
        match row.as_ref().and_then(|r| r.get("dateIso")) {
            None | Some(mongodb::bson::Bson::Null) => Ok(String::new()),
            Some(mongodb::bson::Bson::String(date)) => Ok(date.clone()),
            Some(_) => Err("Invalid chat dateIso".into()),
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    #[tokio::test]
    async fn only_active_copies_are_selected_by_owner_and_room() {
        let room = doc! {"id":"room","ownerUserId":"me","memberIds":["a","b"],
            "supportCase":{"status":"picked","assignee":{"userId":"a"}}};
        let mongo = Mongo::new(vec![
            cursor("chats", vec![room.clone()]), cursor("chats", vec![]),
            cursor("chats", vec![room, doc! {"id":"room","ownerUserId":"b"}]),
        ]).await;
        let directory = Directory(&mongo.db);
        let copy = directory.find_by_owner_user_id_and_chat_id("me", "room").await.unwrap().unwrap();
        assert_eq!(copy.member_ids, ["a", "b"]);
        assert_eq!(copy.support_case.unwrap().assignee.unwrap().user_id, "a");
        assert!(directory.find_by_owner_user_id_and_chat_id("other", "room").await.unwrap().is_none());
        let copies = directory.find_by_chat_id("room").await.unwrap();
        assert_eq!(copies.len(), 2);
        assert_eq!(copies[1].owner_user_id, "b");
        let commands = mongo.commands();
        for (command, owner) in commands.iter().zip([Some("me"), Some("other"), None]) {
            let mut filter = doc! {"id":"room","archivedAtIso":null};
            if let Some(owner) = owner {
                filter.insert("ownerUserId", owner);
            }
            assert_eq!(command.get_document("filter").unwrap(), &filter);
        }
    }

    #[tokio::test]
    async fn support_counts_group_distinct_rooms_and_propagate_bad_results() {
        let mongo = Mongo::new(vec![
            cursor("chats", vec![doc! {"_id":" picked ","count":2},doc! {"_id":"blocked","count":-1}]),
            cursor("chats", vec![]), cursor("chats", vec![doc! {"_id":"pending","count":"bad"}]),
            doc! {"ok":0,"code":13,"errmsg":"read failed"},
        ]).await;
        let directory = Directory(&mongo.db);
        assert_eq!(directory.support_case_counts("office").await.unwrap(),
                   BTreeMap::from([("picked".into(), 2), ("blocked".into(), 0)]));
        assert!(directory.support_case_counts("").await.unwrap().is_empty());
        for _ in 0..2 {
            assert!(directory.support_case_counts("").await.is_err());
        }
        let commands = mongo.commands();
        for (command, scope) in commands.iter().take(2).zip([Some("office"), None]) {
            let pipeline = command.get_array("pipeline").unwrap();
            let filter = pipeline[0].as_document().unwrap().get_document("$match").unwrap();
            assert_eq!(filter.get_str("supportBaseGroupId").ok(), scope);
            assert!(filter.contains_key("supportBaseGroupId"));
            assert_eq!(pipeline[1].as_document().unwrap(), &doc! {"$group":{"_id":"$id","status":{"$first":"$supportCase.status"}}});
            assert_eq!(pipeline[2].as_document().unwrap(), &doc! {"$group":{"_id":"$status","count":{"$sum":1}}});
        }
    }
}
