use super::deleted_account_purge::PurgeScope;
use mongodb::bson::{Document, doc};

impl PurgeScope {
    pub(super) fn workspace_criteria(&self, group: Option<&str>) -> Document {
        let ids: Vec<_> = self
            .workspaces
            .iter()
            .filter(|(_, owner)| group.is_none_or(|g| g == owner.as_str()))
            .map(|(id, _)| id.as_str())
            .collect();
        if group.is_some() {
            doc! {"$in":ids}
        } else {
            doc! {"$nin":ids}
        }
    }
}
