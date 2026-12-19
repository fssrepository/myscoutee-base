use crate::{
    common::bootstrap::Error,
    domain::accounts::{
        FriendshipReads, UserFriendship, repository::queries::relevant_friendships,
    },
};
use mongodb::{
    Database,
    bson::{Document, doc},
};
use std::collections::HashSet;

pub struct FriendshipFacts<'a>(pub &'a Database);

// Java's String comparison and length both count UTF-16 code units.
fn friendship_id(first: &str, second: &str) -> String {
    let (left, right) = if first.encode_utf16().cmp(second.encode_utf16()).is_gt() {
        (second, first)
    } else {
        (first, second)
    };
    format!("{}:{left}{right}", left.encode_utf16().count())
}

impl FriendshipReads for FriendshipFacts<'_> {
    async fn pair_exists(&self, first: &str, second: &str) -> Result<bool, Error> {
        if first.trim().is_empty() || second.trim().is_empty() || first == second {
            return Ok(false);
        }
        Ok(self
            .0
            .collection::<Document>(UserFriendship::COLLECTION)
            .find_one(doc! {"_id":friendship_id(first,second)})
            .projection(doc! {"_id":1})
            .await?
            .is_some())
    }
    async fn load_friend_ids(&self, viewer: &str) -> Result<HashSet<String>, Error> {
        let mut ids = HashSet::new();
        if viewer.trim().is_empty() {
            return Ok(ids);
        }
        for row in relevant_friendships(self.0, &[viewer.to_owned()]).await? {
            if row.left_user_id == viewer {
                ids.insert(row.right_user_id);
            } else if row.right_user_id == viewer {
                ids.insert(row.left_user_id);
            }
        }
        ids.remove(viewer);
        ids.remove("");
        Ok(ids)
    }
}
