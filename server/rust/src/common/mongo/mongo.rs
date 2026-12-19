use futures_util::TryStreamExt;
use mongodb::{
    Collection, Database,
    bson::{Document, doc},
    error::Result,
};
use serde::{Deserialize, Deserializer, de::DeserializeOwned};
use std::collections::{BTreeMap, HashSet};

/// Use the raw row count. An empty page past the start cannot tell us how
/// many records remain after deletions.
pub async fn page_total<T: Send + Sync>(
    collection: &Collection<T>,
    filter: Document,
    offset: u64,
    limit: i64,
    rows: usize,
) -> Result<u64> {
    if (rows as i64) < limit && (offset == 0 || rows > 0) {
        Ok(offset + rows as u64)
    } else {
        collection.count_documents(filter).await
    }
}

pub fn null_default<'de, T: Deserialize<'de> + Default, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}
pub fn duplicate_key(e: &mongodb::error::Error) -> bool {
    use mongodb::error::{ErrorKind, WriteFailure};
    match e.kind.as_ref() {
        ErrorKind::Write(WriteFailure::WriteError(w)) => w.code == 11000,
        ErrorKind::Command(cmd) => cmd.code == 11000,
        _ => false,
    }
}

pub mod mongo_id {
    use mongodb::bson::{Bson, oid::ObjectId};
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        match Bson::deserialize(d)? {
            Bson::String(s) => Ok(s),
            Bson::ObjectId(id) => Ok(id.to_hex()),
            _ => Err(serde::de::Error::custom("invalid Mongo id")),
        }
    }
    pub fn value(id: &str) -> Bson {
        ObjectId::parse_str(id)
            .map(Bson::ObjectId)
            .unwrap_or_else(|_| Bson::String(id.into()))
    }
    pub fn serialize<S: Serializer>(s: &str, target: S) -> Result<S::Ok, S::Error> {
        value(s).serialize(target)
    }
}
pub async fn ensure_indexes(
    db: &Database,
    collections: &[&str],
) -> std::result::Result<(), crate::common::bootstrap::Error> {
    create_indexes(db, collections, &[]).await
}
pub async fn ensure_named_indexes(
    db: &Database,
    collection: &str,
    names: &[&str],
) -> std::result::Result<(), crate::common::bootstrap::Error> {
    if names.is_empty() {
        return Ok(());
    }
    create_indexes(db, &[collection], names).await
}
async fn create_indexes(
    db: &Database,
    collections: &[&str],
    names: &[&str],
) -> std::result::Result<(), crate::common::bootstrap::Error> {
    let indexes: BTreeMap<String, Vec<Document>> =
        serde_json::from_str(include_str!("indexes.json"))?;
    if collections.iter().any(|k| !indexes.contains_key(*k)) {
        return Err("unknown MongoDB collection".into());
    }
    for (name, mut items) in indexes {
        if !collections.is_empty() && !collections.contains(&name.as_str()) {
            continue;
        }
        if !names.is_empty() {
            items.retain(|d| d.get_str("name").is_ok_and(|n| names.contains(&n)));
            if items.len() != names.len() {
                return Err("missing MongoDB indexes".into());
            }
        }
        db.run_command(doc! {"createIndexes":name,"indexes":items})
            .await?;
    }
    Ok(())
}
pub async fn delete_by_any_field(
    db: &Database,
    name: &str,
    user: &str,
    fields: &[&str],
) -> Result<()> {
    if user.trim().is_empty() || name.trim().is_empty() {
        return Ok(());
    }
    let clauses: Vec<_> = fields
        .iter()
        .filter(|f| !f.trim().is_empty())
        .map(|field| doc! {*field:user})
        .collect();
    if !clauses.is_empty() {
        db.collection::<Document>(name)
            .delete_many(doc! {"$or":clauses})
            .await?;
    }
    Ok(())
}
pub async fn anonymize(db: &Database, name: &str, user: &str, fields: &[&str]) -> Result<()> {
    if user.trim().is_empty() || name.trim().is_empty() {
        return Ok(());
    }
    for &field in fields.iter().filter(|f| !f.trim().is_empty()) {
        db.collection::<Document>(name)
            .update_many(doc! {field:user}, doc! {"$set":{field:"deleted-user"}})
            .await?;
    }
    Ok(())
}
pub struct OwnerQuery {
    pub filter: Document,
    pub sort: Document,
    pub skip: usize,
    pub limit: usize,
}
impl OwnerQuery {
    pub async fn find<T, F>(
        &self,
        c: &Collection<T>,
        owner: impl Fn(&T) -> &str,
        select: impl Fn(Vec<String>) -> F,
    ) -> Result<Vec<T>>
    where
        T: DeserializeOwned + Send + Sync + Unpin,
        F: Future<Output = Result<HashSet<String>>>,
    {
        let mut cursor = c
            .find(self.filter.clone())
            .sort(self.sort.clone())
            .batch_size(1000)
            .await?;
        let mut skip = self.skip;
        let mut result = Vec::new();
        loop {
            let mut batch = Vec::new();
            let mut seen = HashSet::new();
            let mut ids = Vec::new();
            while batch.len() < 1000 {
                let Some(item) = cursor.try_next().await? else {
                    break;
                };
                let id = owner(&item);
                if seen.insert(id.to_owned()) {
                    ids.push(id.to_owned())
                }
                batch.push(item)
            }
            if batch.is_empty() {
                return Ok(result);
            }
            let allowed = select(ids).await?;
            for item in batch {
                if !allowed.contains(owner(&item)) {
                    continue;
                }
                if skip > 0 {
                    skip -= 1;
                    continue;
                }
                result.push(item);
                if result.len() == self.limit {
                    return Ok(result);
                }
            }
        }
    }
}
