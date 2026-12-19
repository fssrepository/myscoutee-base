use crate::common::bootstrap::Error;
use std::collections::{HashMap, HashSet};
pub trait FriendshipReads: Sync {
    fn pair_exists(
        &self,
        first: &str,
        second: &str,
    ) -> impl Future<Output = Result<bool, Error>> + Send;
    fn load_friend_ids(
        &self,
        viewer: &str,
    ) -> impl Future<Output = Result<HashSet<String>, Error>> + Send;
}
/// One cache per request and source. Background work queries the pair directly.
#[derive(Default)]
pub struct FriendshipCache(HashMap<(bool, String), HashSet<String>>);
impl FriendshipCache {
    pub async fn friend_ids(
        &mut self,
        source: &impl FriendshipReads,
        demo: bool,
        viewer: &str,
    ) -> Result<&HashSet<String>, Error> {
        use std::collections::hash_map::Entry;
        Ok(match self.0.entry((demo, viewer.to_owned())) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => e.insert(if viewer.trim().is_empty() {
                HashSet::new()
            } else {
                source.load_friend_ids(viewer).await?
            }),
        })
    }
    pub async fn are_friends(
        cache: Option<&mut Self>,
        source: &impl FriendshipReads,
        demo: bool,
        first: &str,
        second: &str,
    ) -> Result<bool, Error> {
        if first == second || first.trim().is_empty() || second.trim().is_empty() {
            return Ok(false);
        }
        match cache {
            Some(c) => Ok(c.friend_ids(source, demo, second).await?.contains(first)),
            None => source.pair_exists(first, second).await,
        }
    }
}
