use super::{ObjectStore, S3Store, media_storage::VARIANTS};
use crate::{
    common::bootstrap::Error,
    domain::media::{document::MediaDeletion, extract_key, image_group, valid_key},
};
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{DateTime, doc},
    options::{UpdateManyModel, UpdateOneModel},
};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use uuid::Uuid;

pub const BATCH_SIZE: i64 = 100;
pub const MAX_ATTEMPTS: i32 = 3;

#[derive(Clone)]
pub struct MediaDeletionProcessor {
    pub db: Database,
    pub store: Option<Arc<S3Store>>,
    pub separate_retry_queue: bool,
}
#[derive(Default)]
pub struct DeletionResult {
    pub deleted: i32,
    pub failed: i32,
}

fn deletion_keys(refs: &[String]) -> Result<Vec<String>, Error> {
    let mut seen = HashSet::new();
    let mut keys = vec![];
    for reference in refs {
        let key = extract_key(reference)
            .filter(|k| valid_key(k))
            .ok_or("invalid managed media reference")?;
        if let Some(group) = image_group(&key) {
            keys.push(format!("{group}/original"));
            keys.extend(
                VARIANTS
                    .iter()
                    .map(|(name, _, _)| format!("{group}/{name}")),
            );
        } else {
            keys.push(key)
        }
    }
    keys.retain(|k| seen.insert(k.clone()));
    Ok(keys)
}
fn permanent(code: &str) -> bool {
    matches!(
        code,
        "AccessDenied"
            | "InvalidAccessKeyId"
            | "SignatureDoesNotMatch"
            | "InvalidArgument"
            | "InvalidRequest"
            | "InvalidBucketName"
            | "NoSuchBucket"
            | "MethodNotAllowed"
            | "HTTP_400"
            | "HTTP_401"
            | "HTTP_403"
            | "HTTP_404"
            | "HTTP_405"
    )
}
impl MediaDeletionProcessor {
    pub async fn enqueue(&self, group: Option<&str>, refs: &[String]) -> Result<(), Error> {
        if refs.is_empty()
            || refs.len() > BATCH_SIZE as usize
            || group.is_some_and(|g| g.trim().is_empty() || g.encode_utf16().count() > 512)
        {
            return Err("invalid media deletion batch".into());
        }
        let keys = deletion_keys(refs)?;
        let ns = self
            .db
            .collection::<MediaDeletion>(MediaDeletion::COLLECTION)
            .namespace();
        let now = DateTime::now();
        let writes=keys.into_iter().map(|key|{
 // Stable receipt identity shared with Java.
 let id=crate::common::receipt_id(&format!("{}\n{key}",group.unwrap_or("null")));
 let item=doc!{"baseGroupId":group,"key":key,"createdAt":now,"nextAttemptAt":now,"attempts":0,"status":"pending"};
 UpdateOneModel::builder().namespace(ns.clone()).filter(doc!{"_id":id}).update(doc!{"$setOnInsert":item}).upsert(true).build()
 }).collect::<Vec<_>>();
        self.db.client().bulk_write(writes).ordered(false).await?;
        Ok(())
    }

    pub async fn process(
        &self,
        group: Option<&str>,
        now: DateTime,
        retry: Option<&str>,
        started: Option<&str>,
    ) -> Result<DeletionResult, Error> {
        let store = self.store.as_ref().ok_or("media storage is unavailable")?;
        let c = self
            .db
            .collection::<MediaDeletion>(MediaDeletion::COLLECTION);
        let expired = doc! {"baseGroupId":group,"status":"processing","attempts":{"$gte":MAX_ATTEMPTS},"nextAttemptAt":{"$lte":now}};
        c.update_many(expired,doc!{"$set":{"status":"failed","lastError":"OutcomeUnknown"},"$unset":{"nextAttemptAt":"","claim":""}}).await?;
        let mut due = doc! {"baseGroupId":group,"attempts":{"$lt":MAX_ATTEMPTS}};
        if let Some(batch) = retry {
            due.insert("retryTaskId", batch);
            due.insert("status", doc! {"$in":["retry","processing"]});
            due.insert(
                "$or",
                vec![doc! {"status":"retry"}, doc! {"nextAttemptAt":{"$lte":now}}],
            );
        } else {
            due.insert("nextAttemptAt", doc! {"$lte":now});
            if self.separate_retry_queue {
                due.insert("status", "pending");
            } else {
                due.insert("status", doc! {"$in":["pending","retry","processing"]});
            }
        }
        let selected = c
            .find(due.clone())
            .sort(doc! {"nextAttemptAt":1,"_id":1})
            .limit(BATCH_SIZE)
            .await?
            .try_collect::<Vec<_>>()
            .await?;
        if selected.is_empty() {
            return Ok(DeletionResult::default());
        }
        let ids = selected.into_iter().map(|i| i.id).collect::<Vec<_>>();
        let claim = Uuid::new_v4().to_string();
        let mut fields = doc! {"claim":&claim,"status":"processing","nextAttemptAt":DateTime::from_millis(now.timestamp_millis()+120000)};
        if self.separate_retry_queue && retry.is_none() {
            fields.insert("retryTaskId", &claim);
            if let Some(stamp) = started {
                fields.insert("retryJobStartedAtIso", stamp);
            }
        }
        due.insert("_id", doc! {"$in":&ids});
        c.update_many(due, doc! {"$set":fields,"$inc":{"attempts":1}})
            .await?;
        let batch = c
            .find(doc! {"_id":{"$in":ids},"claim":&claim})
            .await?
            .try_collect::<Vec<_>>()
            .await?;
        if batch.is_empty() {
            return Ok(DeletionResult::default());
        }
        let mut seen = HashSet::new();
        let keys = batch
            .iter()
            .filter(|item| seen.insert(&item.key))
            .map(|item| item.key.clone())
            .collect::<Vec<_>>();
        let errors: HashMap<_, _> = match store.delete_batch(&keys).await {
            Ok(list) => list
                .into_iter()
                .map(|f| {
                    (
                        f.key,
                        if f.code.is_empty() {
                            "Unknown".into()
                        } else {
                            f.code
                        },
                    )
                })
                .collect(),
            Err(_) => keys
                .into_iter()
                .map(|k| (k, "OutcomeUnknown".to_owned()))
                .collect(),
        };
        let mut completed = vec![];
        let mut failures = HashMap::<(&str, &str), Vec<String>>::new();
        let size = batch.len() as i32;
        for item in batch {
            if let Some(code) = errors.get(&item.key) {
                let status = if item.attempts >= MAX_ATTEMPTS || permanent(code) {
                    "failed"
                } else {
                    "retry"
                };
                failures.entry((status, code)).or_default().push(item.id)
            } else {
                completed.push(item.id)
            }
        }
        let deleted = completed.len() as i32;
        if deleted > 0 {
            c.delete_many(doc! {"_id":{"$in":completed},"claim":&claim})
                .await?;
        }
        if !failures.is_empty() {
            let mut writes = vec![];
            for ((status, code), ids) in failures {
                let mut set = doc! {"status":status,"lastError":code};
                let mut unset = doc! {"claim":""};
                if status == "retry" && !self.separate_retry_queue {
                    set.insert(
                        "nextAttemptAt",
                        DateTime::from_millis(now.timestamp_millis() + 60000),
                    );
                } else {
                    unset.insert("nextAttemptAt", "");
                }
                writes.push(
                    UpdateManyModel::builder()
                        .namespace(c.namespace())
                        .filter(doc! {"_id":{"$in":ids},"claim":&claim})
                        .update(doc! {"$set":set,"$unset":unset})
                        .build(),
                );
            }
            self.db.client().bulk_write(writes).ordered(false).await?;
        }
        Ok(DeletionResult {
            deleted,
            failed: size - deleted,
        })
    }
}
