use crate::domain::notifications::Routing;
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{Document, doc},
    error::{Error, Result},
};
use std::collections::{HashMap, HashSet};

// Match any included workspace, or none of the registered workspaces for the default job.
pub async fn matching_owners(
    db: &Database,
    routing: Routing,
    group: Option<&str>,
    ids: Vec<String>,
) -> Result<HashSet<String>> {
    let users: Vec<_> = db
        .collection::<Document>("users")
        .find(doc! {"userId":{"$in":ids}})
        .projection(doc! {"userId":1,"workspaceGroupId":1})
        .await?
        .try_collect()
        .await?;
    let workspaces: Vec<_> = users
        .iter()
        .filter_map(|u| {
            u.get_str("workspaceGroupId")
                .ok()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect();
    let spaces = if let Some(load) = routing.workspaces
        && !workspaces.is_empty()
    {
        load(db, &workspaces)
            .await
            .map_err(|e| Error::custom(e.to_string()))?
    } else {
        HashMap::new()
    };
    let mut included = HashMap::<String, bool>::new();
    for row in users {
        let Ok(owner) = row.get_str("userId") else {
            continue;
        };
        let registered = spaces
            .get(row.get_str("workspaceGroupId").unwrap_or_default())
            .and_then(|s| s.base_id.as_deref());
        *included.entry(owner.into()).or_default() |=
            registered.is_some_and(|base| group.is_none_or(|g| g == base));
    }
    Ok(included
        .into_iter()
        .filter_map(|(id, found)| (found == group.is_some()).then_some(id))
        .collect())
}
