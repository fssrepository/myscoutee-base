use super::{
    huawei_push_delivery::HuaweiPushDelivery,
    notification_outbox::{Outbox, each_address, hash},
    notification_rule_registry::NotificationRuleRegistry,
};
use crate::{
    common::{bootstrap::Error, distinct_ids, first_non_blank, iso, mongo_id},
    domain::{
        accounts::Recipient,
        administration::{AdminTelemetryEvent, service::admin_telemetry},
        notifications::NotificationOutboxItem as Item,
        platform::{
            FirebaseBatchSendResult, PushMessage, PushMulticast, Runtime, WebPush,
            service::DeploymentFirebaseRuntime,
        },
    },
};
use mongodb::{
    Collection,
    bson::{Document, doc},
};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};
use time::OffsetDateTime;

type Connected = Arc<dyn Fn(bool, &str, &str) -> bool + Send + Sync>;
#[derive(Clone)]
struct Worker {
    accounts: super::user_notification::InboxAccount,
    registry: Arc<NotificationRuleRegistry>,
    group: Option<String>,
    firebase: Arc<DeploymentFirebaseRuntime>,
    config: Arc<Runtime>,
    connected: Connected,
    huawei: Option<Arc<HuaweiPushDelivery>>,
    chunk: usize,
    parameters: Option<Parameters>,
}
fn lease(item: &Item) -> Document {
    doc! {"_id":mongo_id::value(&item.id),"status":"running","lockedUntil":&item.locked_until}
}
fn payload(item: &Item) -> (BTreeMap<String, String>, WebPush) {
    let mut p = item.payload.clone();
    let get = |key: &str| {
        item.payload
            .get(key)
            .map(String::as_str)
            .unwrap_or_default()
    };
    let first = |values: &[&str]| {
        first_non_blank(values.iter().copied())
            .unwrap_or_default()
            .to_owned()
    };
    let icon = |v: String| match v.strip_prefix('/').unwrap_or(&v).to_ascii_lowercase().as_str() {
        "" | "assets/logo/heart.webp" | "assets/logo/heart.png" => {
            first(&[get("productLogoUrl"), get("product_logo_url")])
        }
        _ => v,
    };
    let title = first(&[
        &item.title,
        get("title"),
        get("productName"),
        get("product_name"),
    ]);
    let body = first(&[&item.body, get("body"), "You have a new notification."]);
    let link = first(&[&item.click_url, get("url"), "/game"]);
    let tag = first(&[&item.tag, get("tag"), &item.notification_type]);
    let badge = icon(first(&[&item.badge_url, get("badge")]));
    let icon = icon(first(&[&item.icon_url, get("icon")]));
    p.remove("icon");
    p.remove("badge");
    for (k, v) in [
        ("type", &item.notification_type),
        ("title", &title),
        ("body", &item.body),
        ("url", &link),
        ("icon", &icon),
        ("badge", &badge),
        ("tag", &tag),
    ] {
        if !v.trim().is_empty() {
            p.insert(k.to_owned(), v.trim().to_owned());
        }
    }
    let urgency = if ["chat", "invite", "asset-review"]
        .iter()
        .any(|key| item.notification_type.contains(key))
    {
        "high"
    } else {
        "normal"
    }
    .to_owned();
    (
        p,
        WebPush {
            title,
            body,
            link,
            icon,
            badge,
            tag,
            urgency,
            timestamp_millis: (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64,
        },
    )
}

type FirebaseResult = Result<(FirebaseBatchSendResult, Option<Error>), Error>;

trait Messaging {
    async fn topic(&self, message: PushMessage) -> Result<(), Error>;
    async fn direct(&self, messages: Vec<PushMessage>) -> FirebaseResult;
    async fn multicast(&self, message: PushMulticast) -> FirebaseResult;
}

impl Messaging for Worker {
    async fn topic(&self, message: PushMessage) -> Result<(), Error> {
        self.firebase.messaging(self.registry.demo).await?.send(&message).await
    }

    async fn direct(&self, messages: Vec<PushMessage>) -> FirebaseResult {
        self.firebase.messaging(self.registry.demo).await?.send_all(&messages).await
    }

    async fn multicast(&self, message: PushMulticast) -> FirebaseResult {
        self.firebase.messaging(self.registry.demo).await?.send_multicast(&message).await
    }
}

struct Batch {
    interrupted: Option<Error>,
    success: i32,
    failure: i32,
    invalid: HashSet<String>,
}

impl Worker {
    fn outbox(&self) -> Outbox<'_> {
        Outbox {
            db: &self.registry.db,
            demo: self.registry.demo,
            firebase: self.config.firebase_enabled(),
            group: self.group.as_deref(),
            routing: Default::default(),
        }
    }
    fn queue(&self) -> Collection<Document> {
        self.registry.db.collection(Item::COLLECTION)
    }
    fn recipients(&self, item: &Item) -> Vec<String> {
        if item.firebase_delivery_requested.is_some() {
            return item
                .firebase_devices
                .iter()
                .filter(|(_, devices)| !devices.is_empty())
                .map(|(id, _)| id.clone())
                .collect();
        }
        let mut ids = distinct_ids(item.recipient_user_ids.iter().map(String::as_str));
        if item.notification_type == "chat-message"
            && let Some(chat) = first_non_blank([
                item.entity_id.as_str(),
                item.payload
                    .get("chatId")
                    .map(String::as_str)
                    .unwrap_or_default(),
            ])
        {
            ids.retain(|id| !(self.connected)(self.registry.demo, chat, id));
        }
        ids
    }
    async fn registrations(
        &self,
        item: &Item,
        ids: &[String],
        progress: bool,
    ) -> Result<[Vec<String>; 3], Error> {
        if ids.is_empty() {
            return Ok(Default::default());
        }
        let sender = first_non_blank([
            item.payload
                .get("senderUserId")
                .map(String::as_str)
                .unwrap_or_default(),
            item.payload
                .get("actorUserId")
                .map(String::as_str)
                .unwrap_or_default(),
            &item.created_user,
        ])
        .unwrap_or_default();
        let mut ids = ids.to_vec();
        let users = self
            .accounts
            .delivery_profiles(&self.registry.db, &mut ids, sender)
            .await?;
        let mut completed = HashSet::new();
        if progress {
            let saved = self
                .queue()
                .find_one(lease(item))
                .projection(doc! {"completedPushHashes":1})
                .await?
                .ok_or("push delivery checkpoint unavailable")?;
            for value in saved.get_array("completedPushHashes")? {
                completed.insert(value.as_str().ok_or("invalid push checkpoint")?.to_owned());
            }
        }
        Ok(Self::destinations(item, &ids, &users, &completed))
    }
    fn destinations(
        item: &Item,
        ids: &[String],
        users: &std::collections::HashMap<String, Recipient>,
        completed: &HashSet<String>,
    ) -> [Vec<String>; 3] {
        let mut groups: [Vec<String>; 3] = Default::default();
        let mut seen = HashSet::new();
        for id in ids {
            let Some(user) = users.get(id) else { continue };
            each_address(user, |device, address| {
                let provider = if address.starts_with("hms:") {
                    1
                } else if address.starts_with("ios:") {
                    2
                } else {
                    0
                };
                let digest = hash(address);
                // Recheck the exact registration, never retarget queued work to a rotated address.
                if item.firebase_delivery_requested.is_none() {
                    if provider != 0 {
                        return;
                    }
                } else if item
                    .firebase_devices
                    .get(id)
                    .and_then(|devices| devices.get(device))
                    != Some(&digest)
                {
                    return;
                }
                if !completed.contains(&digest) && seen.insert(digest) {
                    groups[provider].push(address.to_owned())
                }
            });
        }
        groups
    }
    async fn batch(
        &self, item: &Item, provider: usize, tokens: &[String], firebase: &impl Messaging,
    ) -> Result<Batch, Error> {
        let (data, web) = payload(item);
        if provider == 1 {
            let raw: Vec<_> = tokens
                .iter()
                .map(|t| t.strip_prefix("hms:").unwrap_or(t).to_owned())
                .collect();
            let invalid = self
                .huawei
                .as_ref()
                .ok_or("Huawei unavailable")?
                .send(&raw, &web.title, &web.body)
                .await?;
            return Ok(Batch {
                interrupted: None,
                success: (tokens.len() - invalid.len()) as i32,
                failure: invalid.len() as i32,
                invalid: invalid.into_iter().map(|t| format!("hms:{t}")).collect(),
            });
        }
        let (result, interrupted) = if provider != 2 && item.delivery_strategy == "direct" {
            let messages = tokens
                .iter()
                .map(|t| PushMessage {
                    data: data.clone(),
                    token: t.clone(),
                    topic: String::new(),
                    web_push: Some(web.clone()),
                })
                .collect::<Vec<_>>();
            firebase.direct(messages).await?
        } else {
            firebase
                .multicast(PushMulticast {
                    tokens: tokens.to_owned(),
                    data,
                    web_push: Some(web),
                })
                .await?
        };
        let invalid = result
            .responses
            .iter()
            .zip(tokens)
            .filter(|(r, _)| {
                !r.successful
                    && matches!(r.error_code.as_str(), "UNREGISTERED" | "INVALID_ARGUMENT")
            })
            .map(|(_, t)| t.clone())
            .collect();
        Ok(Batch {
            interrupted,
            success: result.success_count,
            failure: result.failure_count,
            invalid,
        })
    }
    async fn checkpoint(
        &self,
        item: &Item,
        done: &[String],
        success: i32,
        failure: i32,
    ) -> Result<(), Error> {
        let hashes: Vec<_> = done.iter().map(|t| hash(t)).collect();
        let row=self.queue().update_one(lease(item),doc!{"$set":{"tokenSuccessCount":success,"tokenFailureCount":failure},"$addToSet":{"completedPushHashes":{"$each":hashes}}}).await?;
        if row.matched_count != 1 {
            return Err("push delivery lease expired".into());
        }
        Ok(())
    }
    async fn deliver(&self, item: &Item) -> Result<(i32, i32), Error> {
        self.deliver_with(item, self).await
    }

    async fn deliver_with(&self, item: &Item, firebase: &impl Messaging) -> Result<(i32, i32), Error> {
        if item.firebase_delivery_requested == Some(false) {
            return Ok((0, 0));
        }
        if item.delivery_strategy == "topic" && !item.topic_name.trim().is_empty() {
            let (data, web) = payload(item);
            firebase
                .topic(PushMessage {
                    token: String::new(),
                    topic: item.topic_name.trim().into(),
                    data,
                    web_push: Some(web),
                })
                .await?;
            return Ok((1, 0));
        }
        let ids = self.recipients(item);
        let (mut success, mut failure) = (
            item.token_success_count.unwrap_or_default(),
            item.token_failure_count.unwrap_or_default(),
        );
        let groups = self
            .registrations(item, &ids, success + failure > 0)
            .await?;
        let mut remaining = groups.iter().map(Vec::len).sum::<usize>();
        let mut failed = None;
        for (provider, devices) in groups.iter().enumerate() {
            for chunk in devices.chunks(self.chunk) {
                let result = match self.batch(item, provider, chunk, firebase).await {
                    Ok(v) => v,
                    Err(e) => {
                        failed = Some(e);
                        break;
                    }
                };
                let confirmed = (result.success + result.failure) as usize;
                if confirmed == 0 {
                    failed = Some(
                        result
                            .interrupted
                            .unwrap_or_else(|| "missing push response".into()),
                    );
                    break;
                }
                let chunk = &chunk[..confirmed];
                success += result.success;
                failure += result.failure;
                remaining -= chunk.len();
                if remaining > 0 {
                    self.checkpoint(item, chunk, success, failure).await?;
                }
                if !result.invalid.is_empty() {
                    let (n, changed) = self
                        .accounts
                        .remove_invalid(&self.registry.db, &ids, &result.invalid)
                        .await?;
                    if changed > 0 {
                        admin_telemetry::record(
                            &self.registry.redis,
                            self.registry.demo,
                            self.group.as_deref(),
                            AdminTelemetryEvent {
                                event_key: "notification.tokens.removed".into(),
                                domain: "notifications".into(),
                                actor_user_id: "system".into(),
                                amount: Some(n),
                                tags: [("users".into(), changed.to_string())].into(),
                                ..Default::default()
                            },
                        )
                        .await;
                    }
                }
                if let Some(error) = result.interrupted {
                    failed = Some(error);
                    break;
                }
            }
        }
        if let Some(e) = failed {
            return Err(e);
        }
        Ok((success, failure))
    }
}

use super::{
    notification_outbox::{Parameters, push_settings},
    notification_rule_registry::{JobAdmission, JobRule},
};
use crate::common::resolve_local_time;
use crate::{common::changes::Subscription, domain::accounts::AccountLogin};
use chrono::{DateTime, Timelike};
use chrono_tz::Tz;
use futures_util::TryStreamExt;
use mongodb::options::ReturnDocument;
use time::Duration;
use tokio::time::Instant;

const RULE: &str = "notification-outbox";
#[derive(Clone, Copy)]
struct Policy {
    batch: i64,
    workers: usize,
    retries: i32,
    start: u32,
    end: u32,
    lease: Duration,
    backoff: Duration,
    zone: Tz,
}

fn outbox_int(key: &str, fallback: i64) -> i64 {
    std::env::var(format!("NOTIFICATIONS_OUTBOX_{key}"))
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(fallback)
}

impl Policy {
    fn inside(&self, h: u32) -> bool {
        if self.start < self.end {
            h >= self.start && h < self.end
        } else {
            h >= self.start || h < self.end
        }
    }
    fn opening(&self, now: OffsetDateTime) -> Option<OffsetDateTime> {
        let local = DateTime::from_timestamp(now.unix_timestamp(), now.nanosecond())?
            .with_timezone(&self.zone);
        if self.inside(local.hour()) {
            return None;
        }
        let wall = local.date_naive().and_hms_opt(self.start, 0, 0)?;
        let mut at = resolve_local_time(wall, self.zone, None)?;
        if at <= local {
            at = resolve_local_time(wall + chrono::Duration::days(1), self.zone, None)?;
        }
        OffsetDateTime::from_unix_timestamp(at.timestamp()).ok()
    }
}

impl Worker {
    async fn policy(&self) -> Result<Policy, Error> {
        let get = push_settings(self.parameters, &self.registry.db, self.group.as_deref()).await?;
        let hour = |name: &str, fallback: i64| {
            let n = outbox_int(&format!("DELIVERY_WINDOW_{name}_HOUR"), fallback);
            if (0..=24).contains(&n) { n } else { fallback }
        };
        Ok(Policy {
            batch: outbox_int("BATCH_SIZE", 50).clamp(1, 500),
            workers: get("maxWorkers", "MAX_WORKERS", 1, 1, 64) as usize,
            retries: get(
                "maxRetries",
                "MAX_RETRIES",
                outbox_int("MAX_RETRIES", 5).max(1),
                0,
                20,
            ) as i32,
            start: get(
                "firebaseWindowStartHour",
                "FIREBASE_WINDOW_START_HOUR",
                hour("START", 0),
                0,
                23,
            ) as u32,
            end: get(
                "firebaseWindowEndHour",
                "FIREBASE_WINDOW_END_HOUR",
                hour("END", 24),
                0,
                24,
            ) as u32,
            lease: Duration::milliseconds(outbox_int("LEASE_MS", 300000).max(1000)),
            backoff: Duration::seconds(get(
                "initialBackoffSeconds",
                "INITIAL_BACKOFF_SECONDS",
                outbox_int("RETRY_BASE_MS", 60000) / 1000,
                1,
                86400,
            )),
            zone: crate::common::system_time_zone(),
        })
    }
    async fn process(&self, item: Item, p: Policy) -> Result<(), Error> {
        let result = self.deliver(&item).await;
        let now = OffsetDateTime::now_utc();
        let stamp = iso(now);
        let mut fields = doc! {"updatedDate":&stamp,"pendingCounterTracked":false};
        let mut unset = doc! {"lockedUntil":""};
        match result {
            Ok((success, failure)) => {
                fields.extend(doc!{"status":"sent","sentDate":stamp,"tokenSuccessCount":success,"tokenFailureCount":failure});
                unset.extend(doc! {"completedPushHashes":"","lastError":""});
            }
            Err(_) => {
                let attempt = item
                    .retry_count
                    .unwrap_or_default()
                    .max(0)
                    .saturating_add(1);
                fields.extend(doc! {"retryCount":attempt,"lastError":"Push delivery failed."});
                if attempt >= p.retries {
                    fields.extend(doc! {"status":"failed","nextRetryAt":null});
                } else {
                    let delay = p.backoff * (1_i32 << (attempt - 1).min(8));
                    fields.extend(doc!{"status":"pending","pendingCounterTracked":item.pending_counter_tracked==Some(true),"nextRetryAt":iso(now+delay)});
                }
            }
        }
        self.queue()
            .update_one(lease(&item), doc! {"$set":fields,"$unset":unset})
            .await?;
        Ok(())
    }

    fn pending(&self) -> Document {
        doc! {"baseGroupId":&self.group,"status":"pending"}
    }
    async fn send_due(
        &self,
        mut filter: Document,
        p: Policy,
        now: OffsetDateTime,
    ) -> Result<i32, Error> {
        if p.opening(now).is_some() {
            filter.insert("firebaseDeliveryRequested", false);
        } else if !self.config.firebase_enabled() {
            filter.insert("firebaseDeliveryRequested", doc! {"$ne":null});
        }
        let stamp = iso(now);
        filter.insert(
            "$and",
            vec![doc! {"$or":[{"lockedUntil":null},{"lockedUntil":{"$lte":&stamp}}]}],
        );
        let candidates: Vec<Document> = self
            .queue()
            .find(filter.clone())
            .sort(doc! {"createdDate":1})
            .projection(doc! {"_id":1})
            .limit(p.batch)
            .await?
            .try_collect()
            .await?;
        let outbox = self.registry.db.collection::<Item>(Item::COLLECTION);
        let mut deliveries = tokio::task::JoinSet::new();
        let mut results = Vec::new();
        let mut claim_error = None;
        for row in candidates {
            let Some(id) = row.get("_id") else { continue };
            if id == &mongodb::bson::Bson::Null || id.as_str() == Some("") {
                continue;
            }
            if deliveries.len() >= p.workers {
                results.push(deliveries.join_next().await.unwrap());
            }
            filter.insert("_id", id.clone());
            let update = doc!{"$set":{
                "status":"running", "startedDate":&stamp, "updatedDate":&stamp,
                "lockedUntil":iso(OffsetDateTime::now_utc()+p.lease)
            }};
            match outbox.find_one_and_update(filter.clone(), update)
                .return_document(ReturnDocument::After)
                .await
            {
                Ok(Some(item)) => {
                    let worker = self.clone();
                    deliveries.spawn(async move { worker.process(item, p).await });
                }
                Ok(None) => continue,
                Err(error) => {
                    claim_error = Some(error);
                    break;
                }
            }
        }
        // Never cancel a provider request after its notification has been claimed.
        while let Some(result) = deliveries.join_next().await {
            results.push(result);
        }
        if let Some(error) = claim_error {
            return Err(error.into());
        }
        let count = results.len() as i32;
        for result in results {
            result??;
        }
        Ok(count)
    }
    async fn exists(&self, filter: Document) -> Result<bool, Error> {
        Ok(self
            .queue()
            .find_one(filter)
            .projection(doc! {"_id":1})
            .await?
            .is_some())
    }
    async fn tick(&self, job: JobRule) -> Result<Option<Instant>, Error> {
        let now = OffsetDateTime::now_utc();
        let _ = self.outbox().refresh_pending(&iso(now)).await;
        // Rule changes wake every group. Empty groups do not need policy or due-date queries.
        if !job
            .find()
            .await?
            .is_some_and(|rule| rule.enabled == Some(true))
            || !self.exists(self.pending()).await?
        {
            return Ok(None);
        }
        let p = self.policy().await?;
        let mut due = self.pending();
        due.insert(
            "$or",
            vec![
                doc! {"nextRetryAt":null},
                doc! {"nextRetryAt":{"$lte":iso(now)}},
            ],
        );
        if self.exists(due.clone()).await?
            && let Some(run) = job
                .begin(
                    JobAdmission::Scheduled,
                    "Scheduled notification outbox delivery started.",
                    RULE,
                    now,
                )
                .await?
        {
            match self.send_due(due, p, now).await {
                Ok(count) => {
                    if count > 0 {
                        let _ = self
                            .outbox()
                            .refresh_pending(&iso(OffsetDateTime::now_utc()))
                            .await;
                    }
                    run.finish(
                        count,
                        "completed",
                        "Processed pending notification outbox delivery decisions.",
                    )
                    .await?;
                }
                Err(err) => {
                    let _ = run
                        .finish(0, "failed", "Notification outbox delivery failed.")
                        .await;
                    return Err(err);
                }
            }
        }
        self.next(p, OffsetDateTime::now_utc()).await
    }

    async fn next(&self, p: Policy, now: OffsetDateTime) -> Result<Option<Instant>, Error> {
        let mut earliest = None;
        let epoch = mongodb::bson::DateTime::from_millis(0);
        let date = |key: &str| doc! {"$convert":{"input":format!("${key}"),"to":"date","onNull":epoch,"onError":epoch}};
        for push in [false, true] {
            let mut filter = self.pending();
            if push && self.config.firebase_enabled() {
                filter.insert("firebaseDeliveryRequested", doc! {"$ne":false});
            } else {
                filter.insert("firebaseDeliveryRequested", push);
            }
            let pipeline = [
                doc! {"$match":filter},
                doc! {"$project":{"due":{"$max":[date("nextRetryAt"),date("lockedUntil")]}}},
                doc! {"$sort":{"due":1}},
                doc! {"$limit":1},
            ];
            let Some(row) = self.queue().aggregate(pipeline).await?.try_next().await? else {
                continue;
            };
            let millis = row.get_datetime("due")?.timestamp_millis();
            let mut at = OffsetDateTime::from_unix_timestamp_nanos(i128::from(millis) * 1_000_000)?
                .max(now + Duration::seconds(5));
            if push && let Some(open) = p.opening(now) {
                at = at.max(open)
            }
            if earliest.is_none_or(|value| value > at) {
                earliest = Some(at)
            }
        }
        Ok(earliest.map(|at| Instant::now() + (at - now).unsigned_abs()))
    }
    async fn wake(&self) -> Result<Option<Instant>, Error> {
        let mut earliest = None;
        for job in self.registry.configured_groups(RULE).await? {
            let mut worker = self.clone();
            worker.group = job.group.clone();
            if let Some(at) = worker.tick(job).await?
                && earliest.is_none_or(|v| at < v)
            {
                earliest = Some(at)
            }
        }
        Ok(earliest)
    }
}

pub fn start(
    registries: &[Arc<NotificationRuleRegistry>],
    login: &AccountLogin,
    connected: Connected,
) {
    start_with_accounts(
        registries,
        login,
        connected,
        #[cfg(feature = "transport")]
        None,
    )
}

pub fn start_with_accounts(
    registries: &[Arc<NotificationRuleRegistry>],
    login: &AccountLogin,
    connected: Connected,
    #[cfg(feature = "transport")] accounts: Option<Arc<crate::common::transport::Client>>,
) {
    for registry in registries {
        let changes = if registry.demo {
            &login.databases.demo_changes
        } else {
            &login.databases.changes
        };
        let worker = Worker {
            #[cfg(feature = "transport")]
            accounts: super::user_notification::InboxAccount::for_mode(
                accounts.as_ref(),
                registry.demo,
            ),
            #[cfg(not(feature = "transport"))]
            accounts: false.into(),
            registry: registry.clone(),
            group: None,
            firebase: login.firebase.clone(),
            config: login.config.clone(),
            connected: connected.clone(),
            huawei: HuaweiPushDelivery::from_env(registry.demo).map(Arc::new),
            chunk: outbox_int("FIREBASE_CHUNK_SIZE", 500).clamp(1, 500) as usize,
            parameters: login.notifications.parameters,
        };
        changes.watch(Subscription {
            name: RULE,
            collections: vec![Item::COLLECTION, "notificationRuleConfigs"],
            fields: vec![
                "status",
                "nextRetryAt",
                "lockedUntil",
                "firebaseDeliveryRequested",
                "enabled",
                "timing",
                "scheduleSlots",
                "parameters",
            ],
            before_wakeup: None,
            disconnect: None,
            run: Arc::new(move || {
                let worker = worker.clone();
                Box::pin(async move {
                    worker
                        .wake()
                        .await
                        .map_err(|e| mongodb::error::Error::custom(e.to_string()))
                })
            }),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}};

    async fn worker(replies: Vec<Document>) -> (Mongo, Worker) {
        with_redis(replies, Client::new("127.0.0.1:0").unwrap()).await
    }

    async fn with_redis(replies: Vec<Document>, redis: Client) -> (Mongo, Worker) {
        let mut responses = vec![cursor("deploymentConfigurations", vec![])];
        responses.extend(replies);
        let mongo = Mongo::new(responses).await;
        let changes = Default::default();
        let config = Arc::new(Runtime::load());
        let firebase = DeploymentFirebaseRuntime::start(&mongo.db, &changes, config.clone()).await.unwrap();
        let registry = NotificationRuleRegistry::watch(mongo.db.clone(), &changes,
            redis, false, false);
        let worker = Worker {
            accounts: false.into(), registry, group: None, firebase, config,
            connected: Arc::new(|demo, room, id| !demo && room == "room" && id == "online"),
            huawei: None, chunk: 10, parameters: None,
        };
        (mongo, worker)
    }

    fn written(n: i32) -> Document {
        doc!{"ok":1, "n":n, "nModified":n}
    }

    fn alert() -> Item {
        Item { id: "alert".into(), locked_until: "lease".into(), pending_counter_tracked: Some(true),
            recipient_user_ids: vec!["later".into()], firebase_delivery_requested: Some(true), ..Default::default() }
    }

    fn scheduled(group: &str) -> Document {
        doc!{"ruleKey":RULE,"enabled":true,"baseGroupId":group,"triggerKind":"scheduled_process",
            "timing":{"time":"00:00","timezone":"UTC"}}
    }

    fn pending_count(n: i32) -> [Document; 2] {
        [cursor("notificationOutbox", vec![doc!{"n":n}]), written(1)]
    }

    #[tokio::test]
    async fn watches_real_and_demo_outboxes_and_reports_schedule_read_errors() {
        use crate::common::bootstrap::Databases;
        let mongo = Mongo::new(vec![
            cursor("deploymentConfigurations", vec![]), cursor("appSettings", vec![]),
            cursor("notificationRuleConfigs", vec![]), doc!{"ok":0,"code":13,"errmsg":"denied"},
        ]).await;
        let db = Databases {
            real: mongo.db.clone(), demo: mongo.db.clone(), shared: true,
            changes: Default::default(), demo_changes: Default::default(),
            redis: Client::new("127.0.0.1:0").unwrap(),
        };
        let login = AccountLogin::start(&db).await.unwrap();
        let registries = [false, true].map(|demo| {
            let changes = if demo { &db.demo_changes } else { &db.changes };
            NotificationRuleRegistry::watch(mongo.db.clone(), changes, db.redis.clone(), demo, false)
        });
        start(&registries, &login, Arc::new(|_, _, _| false));
        for (changes, demo) in [(&db.changes, false), (&db.demo_changes, true)] {
            let sub = changes.subscription(RULE).unwrap();
            assert_eq!(sub.collections, ["notificationOutbox", "notificationRuleConfigs"]);
            assert!(sub.fields.contains(&"lockedUntil") && sub.fields.contains(&"timing"));
            let wake = (sub.run)().await;
            if demo { assert!(wake.is_err()); } else { assert!(wake.unwrap().is_none()); }
        }
        assert_eq!(mongo.commands().len(), 4);
    }

    #[tokio::test]
    async fn empty_and_disabled_groups_skip_remote_policy_and_only_the_earliest_retry_wakes() {
        let rules: Vec<_> = ["disabled","empty","later","first","last"].map(scheduled).into();
        let mut replies = vec![cursor("notificationRuleConfigs", rules.clone())];
        let now = OffsetDateTime::now_utc().unix_timestamp();
        for (mut rule, delay) in rules.into_iter().zip([-1, 0, 3600, 60, 120]) {
            replies.extend(pending_count(0));
            if delay < 0 { rule.insert("enabled", false); }
            replies.push(cursor("notificationRuleConfigs", vec![rule]));
            if delay < 0 { continue; }
            if delay == 0 {
                replies.push(cursor("notificationOutbox", vec![]));
                continue;
            }
            replies.extend([
                cursor("notificationOutbox", vec![doc!{"_id":"alert"}]),
                cursor("notificationOutbox", vec![]),
                cursor("notificationOutbox", vec![]),
                cursor("notificationOutbox", vec![doc!{"due":mongodb::bson::DateTime::from_millis((now+delay)*1000)}]),
            ]);
        }
        let (mongo, mut w) = worker(replies).await;
        w.config.set_deployment_firebase(true);
        w.parameters = Some(|_, group| Box::pin(async move {
            assert!(matches!(group, Some("later" | "first" | "last")));
            Ok(doc!{})
        }));
        let tick = w.wake().await.unwrap().unwrap();
        assert!((55..=60).contains(&tick.saturating_duration_since(Instant::now()).as_secs()));
        let commands = mongo.commands();
        let push = commands.last().unwrap().get_array("pipeline").unwrap()[0].as_document().unwrap()
            .get_document("$match").unwrap();
        assert_eq!(push, &doc!{"baseGroupId":"last","status":"pending","firebaseDeliveryRequested":{"$ne":false}});
    }

    #[tokio::test]
    async fn scheduled_runs_record_the_claim_owner_counts_and_sanitized_failures() {
        let rule = scheduled("work");
        let rules = cursor("notificationRuleConfigs", vec![rule.clone()]);
        let claim = doc!{"ok":1,"value":rule};
        let candidate = cursor("notificationOutbox", vec![doc!{"_id":"alert"}]);
        let empty = cursor("notificationOutbox", vec![]);
        for scenario in ["delivered", "empty", "failed", "busy"] {
            let mut replies = vec![rules.clone()];
            replies.extend(pending_count(1));
            replies.extend([rules.clone(), candidate.clone(), candidate.clone(), rules.clone()]);
            if scenario == "busy" {
                replies.push(doc!{"ok":1,"value":null});
            } else {
                replies.push(claim.clone());
                match scenario {
                    "delivered" => {
                        replies.extend([candidate.clone(), doc!{"ok":1,"value":{
                            "_id":"alert","lockedUntil":"lease","firebaseDeliveryRequested":false}}, written(1)]);
                        replies.extend(pending_count(0));
                    }
                    "empty" => replies.push(empty.clone()),
                    _ => replies.push(doc!{"ok":0,"code":13,"errmsg":"private storage details"}),
                }
                replies.push(claim.clone());
            }
            if scenario != "failed" { replies.extend([empty.clone(), empty.clone()]); }
            let (redis, events) = crate::redis_test::recording(vec!["+1-0\r\n",":0\r\n","+2-0\r\n",":0\r\n"]).await;
            let (mongo, w) = with_redis(replies, redis).await;
            let result = w.wake().await;
            assert_eq!(result.is_err(), scenario == "failed", "{scenario}: {result:?}");
            let commands = mongo.commands();
            let writes: Vec<_> = commands.iter().filter(|cmd| {
                cmd.get_str("findAndModify") == Ok("notificationRuleConfigs")
            }).collect();
            let admission = writes[0];
            assert_eq!(admission.get_document("query").unwrap().get_bool("enabled"), Ok(true));
            if scenario == "busy" {
                assert_eq!(writes.len(), 1);
                events.abort();
                continue;
            }
            let started = admission.get_document("update").unwrap().get_document("$set").unwrap()
                .get_str("runState.startedAtIso").unwrap();
            let owner = writes[1].get_document("query").unwrap();
            assert_eq!(owner.get_str("runState.startedAtIso"), Ok(started));
            assert_eq!(owner.get_str("baseGroupId"), Ok("work"));
            let fields = writes[1].get_document("update").unwrap().get_document("$set").unwrap();
            let status = if scenario == "failed" { "failed" } else { "completed" };
            assert_eq!(fields.get_str("runState.lastRunStatus"), Ok(status));
            assert_eq!(fields.get_i32("runState.lastRunCount"), Ok(i32::from(scenario == "delivered")));
            assert!(!fields.get_str("runState.lastRunDetail").unwrap().contains("private"));
            if crate::domain::administration::Stats::telemetry_settings().enabled {
                let sent = tokio::time::timeout(std::time::Duration::from_secs(2), events).await.unwrap().unwrap();
                assert!(sent[2].iter().any(|arg| arg.contains(&format!("jobs.run.{status}"))));
            } else {
                events.abort();
            }
        }
    }

    #[test]
    fn push_uses_saved_brand_without_mutating_the_outbox() {
        let mut item = alert();
        item.notification_type = "chat-message".into();
        item.payload = [
            ("product_name", " Community "), ("product_logo_url", "/brand.png"),
            ("badge", "assets/logo/heart.png"), ("icon", "/assets/logo/heart.webp"),
            ("custom", "kept"),
        ].map(|(key, value)| (key.to_owned(), value.to_owned())).into();
        let saved = item.payload.clone();
        let (data, web) = payload(&item);
        assert_eq!(item.payload, saved);
        assert_eq!(data["custom"], "kept");
        assert_eq!(web.title, "Community");
        assert_eq!(web.body, "You have a new notification.");
        assert_eq!(web.tag, "chat-message");
        assert_eq!(web.urgency, "high");
        assert_eq!(web.link, "/game");
        assert_eq!(web.icon, "/brand.png");
        assert_eq!(web.badge, "/brand.png");
        assert!(web.timestamp_millis > 0);
        item.title = "News".into();
        item.notification_type = "news".into();
        item.body = "Message".into();
        item.icon_url = "/article.webp".into();
        item.click_url = "/news".into();
        let (data, web) = payload(&item);
        assert_eq!(web.title, "News");
        assert_eq!(data["body"], "Message");
        assert_eq!(web.icon, "/article.webp");
        assert_eq!(web.link, "/news");
        assert_eq!(web.urgency, "normal");
        item.payload.clear();
        item.icon_url.clear();
        let (data, _) = payload(&item);
        assert!(!data.contains_key("icon") && !data.contains_key("badge"));
    }

    #[tokio::test]
    async fn saved_devices_take_precedence_and_legacy_chat_suppresses_online_members() {
        let (mongo, worker) = worker(vec![]).await;
        let mut item = alert();
        assert_eq!(worker.deliver(&item).await.unwrap(), (0, 0));
        item.firebase_devices.insert("empty".into(), Default::default());
        assert!(worker.recipients(&item).is_empty());
        item.firebase_devices.insert("owner".into(), [("phone".into(), hash("saved"))].into());
        assert_eq!(worker.recipients(&item), ["owner"]);
        item.firebase_delivery_requested = Some(false);
        assert_eq!(worker.deliver(&item).await.unwrap(), (0, 0));
        item.firebase_delivery_requested = None;
        item.recipient_user_ids = vec!["online".into(), "later".into(), " later ".into()];
        assert_eq!(worker.recipients(&item), ["online", "later"]);
        item.notification_type = "chat-message".into();
        assert_eq!(worker.recipients(&item), ["online", "later"]);
        item.payload.insert("chatId".into(), "room".into());
        assert_eq!(worker.recipients(&item), ["later"]);
        item.entity_id = "other".into();
        assert_eq!(worker.recipients(&item), ["online", "later"]);
        assert_eq!(mongo.commands().len(), 1);
    }

    #[tokio::test]
    async fn claim_skips_missing_and_lost_ids_and_finishes_only_its_lease() {
        let candidates = cursor("notificationOutbox", vec![doc!{}, doc!{"_id":null}, doc!{"_id":""}, doc!{"_id":"lost"}, doc!{"_id":"alert"}]);
        let won = doc!{"ok":1,"value":{"_id":"alert","lockedUntil":"lease","firebaseDeliveryRequested":false}};
        let failed = doc!{"ok":0,"code":13,"errmsg":"denied"};
        for (replies, error) in [
            (vec![failed.clone()], true),
            (vec![candidates.clone(), failed.clone()], true),
            (vec![candidates.clone(), doc!{"ok":1,"value":null}, won.clone(), failed], true),
            (vec![candidates, doc!{"ok":1,"value":null}, won, written(1)], false),
        ] {
            let count = replies.len();
            let (mongo, worker) = worker(replies).await;
            let policy = worker.policy().await.unwrap();
            let result = worker.send_due(worker.pending(), policy, OffsetDateTime::UNIX_EPOCH).await;
            assert_eq!(result.is_err(), error);
            if let Ok(n) = result { assert_eq!(n, 1); }
            let commands = mongo.commands();
            assert_eq!(commands.len(), count + 1);
            if count == 4 {
                let claim = commands[3].get_document("query").unwrap();
                assert_eq!(claim.get_str("_id").unwrap(), "alert");
                assert_eq!(claim.get_str("status").unwrap(), "pending");
                assert_eq!(claim.get_document("firebaseDeliveryRequested").unwrap(), &doc!{"$ne":null});
                let change = commands[4].get_array("updates").unwrap()[0].as_document().unwrap();
                assert_eq!(change.get_document("q").unwrap(), &lease(&alert()));
                let update = change.get_document("u").unwrap();
                assert_eq!(update.get_document("$set").unwrap().get_str("status").unwrap(), "sent");
                assert!(update.get_document("$unset").unwrap().contains_key("completedPushHashes"));
            }
        }
    }

    #[tokio::test]
    async fn serial_worker_finishes_before_claiming_the_next_item() {
        let won = |id: &str| doc!{"ok":1,"value":{"_id":id,"lockedUntil":"lease","firebaseDeliveryRequested":false}};
        let (mongo, w) = worker(vec![
            cursor("notificationOutbox", vec![doc!{"_id":"a"}, doc!{"_id":"b"}]),
            won("a"), written(1), won("b"), written(1),
        ]).await;
        w.config.set_deployment_firebase(true);
        let mut policy = w.policy().await.unwrap();
        assert!(policy.start < 24 && policy.end <= 24);
        policy.workers = 1;
        policy.end = policy.start;
        assert_eq!(w.send_due(w.pending(), policy, OffsetDateTime::UNIX_EPOCH).await.unwrap(), 2);
        let commands = mongo.commands();
        assert!(!commands[1].get_document("filter").unwrap().contains_key("firebaseDeliveryRequested"));
        for (index, id) in [(2, "a"), (4, "b")] {
            assert_eq!(commands[index].get_document("query").unwrap().get_str("_id"), Ok(id));
            assert_eq!(update(&commands[index+1]).get_document("$set").unwrap().get_str("status"), Ok("sent"));
        }
    }

    #[tokio::test]
    async fn a_failed_claim_does_not_cancel_an_already_claimed_delivery() {
        let (mongo, worker) = worker(vec![
            cursor("notificationOutbox", vec![doc!{"_id":"alert"}, doc!{"_id":"next"}, doc!{"_id":"skip"}]),
            doc!{"ok":1,"value":{"_id":"alert","lockedUntil":"lease","firebaseDeliveryRequested":false}},
            // Both in-flight writes fail, regardless of which reaches the database first.
            doc!{"ok":0,"code":13,"errmsg":"denied"}, doc!{"ok":0,"code":13,"errmsg":"denied"}
        ]).await;
        let mut policy = worker.policy().await.unwrap();
        policy.workers = 2;
        assert!(worker.send_due(worker.pending(), policy, OffsetDateTime::UNIX_EPOCH).await.is_err());
        let commands = mongo.commands();
        assert_eq!(commands.len(), 5);
        assert!(commands[3..].iter().any(|cmd| cmd.contains_key("updates")));
        assert!(commands[3..].iter().any(|cmd| cmd.get_document("query").is_ok_and(|q| q.get_str("_id") == Ok("next"))));
    }

    #[tokio::test]
    async fn missing_progress_retries_without_redelivery_and_exhaustion_clears_the_counter() {
        for (prior, status) in [(0, "pending"), (4, "failed")] {
            let (mongo, worker) = worker(vec![cursor("users", vec![]), cursor("notificationOutbox", vec![]), written(1)]).await;
            let mut item = alert();
            item.retry_count = Some(prior);
            item.token_success_count = Some(1);
            item.firebase_devices.insert("owner".into(), [("phone".into(), hash("saved"))].into());
            let policy = worker.policy().await.unwrap();
            worker.process(item, policy).await.unwrap();
            let commands = mongo.commands();
            assert_eq!(commands[2].get_document("filter").unwrap(), &lease(&alert()));
            let change = commands[3].get_array("updates").unwrap()[0].as_document().unwrap();
            let update = change.get_document("u").unwrap();
            let set = update.get_document("$set").unwrap();
            assert_eq!(set.get_str("status").unwrap(), status);
            assert_eq!(set.get_i32("retryCount").unwrap(), prior + 1);
            assert_eq!(set.get_bool("pendingCounterTracked").unwrap(), prior == 0);
            assert_eq!(set.is_null("nextRetryAt"), prior == 4);
            assert_eq!(update.get_document("$unset").unwrap(), &doc!{"lockedUntil":""});
        }
    }

    #[tokio::test]
    async fn checkpoints_store_hashes_only_and_reject_a_changed_lease() {
        let (mongo, worker) = worker(vec![written(1), written(0)]).await;
        let tokens = ["web".into(), "ios:phone".into()];
        worker.checkpoint(&alert(), &tokens, 1, 1).await.unwrap();
        assert!(worker.checkpoint(&alert(), &tokens, 2, 1).await.is_err());
        let commands = mongo.commands();
        let change = commands[1].get_array("updates").unwrap()[0].as_document().unwrap();
        assert_eq!(change.get_document("q").unwrap(), &lease(&alert()));
        assert_eq!(change.get_document("u").unwrap(), &doc!{
            "$set":{"tokenSuccessCount":1,"tokenFailureCount":1},
            "$addToSet":{"completedPushHashes":{"$each":[hash("web"),hash("ios:phone")]}}
        });
    }

    #[derive(Default)]
    struct Provider {
        requests: std::sync::Mutex<Vec<Vec<String>>>,
        replies: std::sync::Mutex<std::collections::VecDeque<FirebaseResult>>,
    }

    impl Provider {
        fn reply(&self, codes: &[&str], interrupted: bool) {
            let mut batch = FirebaseBatchSendResult::default();
            for code in codes {
                let successful = code.is_empty();
                batch.success_count += i32::from(successful);
                batch.failure_count += i32::from(!successful);
                batch.responses.push(crate::domain::platform::FirebaseTokenSendResult {
                    successful, error_code: code.to_string(),
                });
            }
            self.replies.lock().unwrap().push_back(Ok((batch, interrupted.then(|| "offline".into()))));
        }

        fn record(&self, tokens: Vec<String>) -> FirebaseResult {
            self.requests.lock().unwrap().push(tokens);
            self.replies.lock().unwrap().pop_front().unwrap()
        }
    }

    impl Messaging for Provider {
        async fn topic(&self, message: PushMessage) -> Result<(), Error> {
            assert_eq!(message.topic, "news");
            assert!(message.token.is_empty());
            assert_eq!(message.web_push.unwrap().title, "Title");
            Ok(())
        }

        async fn direct(&self, messages: Vec<PushMessage>) -> FirebaseResult {
            assert!(messages.iter().all(|m| m.web_push.is_some() && m.topic.is_empty()));
            self.record(messages.into_iter().map(|m| m.token).collect())
        }

        async fn multicast(&self, message: PushMulticast) -> FirebaseResult {
            assert!(message.web_push.is_some());
            self.record(message.tokens)
        }
    }

    fn update(command: &Document) -> &Document {
        command.get_array("updates").unwrap()[0].as_document().unwrap().get_document("u").unwrap()
    }

    fn planned(addresses: &[&str]) -> (Item, Document) {
        let mut item = alert();
        item.delivery_strategy = "direct".into();
        let mut devices = Vec::new();
        for (index, address) in addresses.iter().enumerate() {
            let id = index.to_string();
            item.firebase_devices.entry("owner".into()).or_default().insert(id.clone(), hash(address));
            let mut d = doc!{"deviceId":id, "notificationsEnabled":true};
            if let Some(raw) = address.strip_prefix("hms:") {
                d.insert("huaweiToken", raw);
            } else if let Some(raw) = address.strip_prefix("ios:") {
                d.insert("platform", "ios-native");
                d.insert("firebaseToken", raw);
            } else {
                d.insert("firebaseToken", *address);
            }
            devices.push(d);
        }
        let profile = doc!{"_id":"owner","userId":"owner","devices":devices,
            "locationCoordinates":{"latitude":1.0,"longitude":2.0}};
        (item, profile)
    }

    #[tokio::test]
    async fn interrupted_batch_retries_only_the_unconfirmed_addresses() {
        let (mut item, profile) = planned(&["sent", "retry", "sent", "ios:phone"]);
        let users = cursor("users", vec![profile]);
        let progress = doc!{"completedPushHashes":[hash("sent"), hash("ios:phone")]};
        let (mongo, w) = worker(vec![users.clone(), written(1), written(1), users,
            cursor("notificationOutbox", vec![progress])]).await;
        let f = Provider::default();
        f.reply(&[""], true);
        f.reply(&[""], false);
        f.reply(&[""], false);
        assert!(w.deliver_with(&item, &f).await.is_err());
        item.token_success_count = Some(2);
        assert_eq!(w.deliver_with(&item, &f).await.unwrap(), (3, 0));
        assert_eq!(*f.requests.lock().unwrap(), [vec!["sent", "retry"], vec!["ios:phone"], vec!["retry"]]);
        let commands = mongo.commands();
        assert_eq!(commands[5].get_document("filter").unwrap(), &lease(&item));
        assert_eq!(update(&commands[2]).get_document("$addToSet").unwrap(),
            &doc!{"completedPushHashes":{"$each":[hash("sent")]}});
    }

    #[tokio::test]
    async fn replacement_before_invalid_device_cleanup_does_not_trigger_a_write() {
        let (item, old) = planned(&["gone"]);
        let (_, new) = planned(&["replacement"]);
        let (mongo, w) = worker(vec![cursor("users", vec![old]), cursor("users", vec![new])]).await;
        let f = Provider::default();
        f.reply(&["UNREGISTERED"], false);
        assert_eq!(w.deliver_with(&item, &f).await.unwrap(), (0, 1));
        assert_eq!(mongo.commands().len(), 3);
    }

    #[tokio::test]
    async fn invalid_device_cleanup_preserves_other_provider_failures() {
        let (item, profile) = planned(&["ios:ok", "ios:gone", "ios:invalid", "ios:other"]);
        let users = cursor("users", vec![profile]);
        let (redis, recorder) = crate::redis_test::recording(vec!["+1-0\r\n", ":0\r\n"]).await;
        let (mongo, w) = with_redis(vec![users.clone(), users, written(1)], redis).await;
        let f = Provider::default();
        f.reply(&["", "UNREGISTERED", "INVALID_ARGUMENT", "OTHER"], false);
        assert_eq!(w.deliver_with(&item, &f).await.unwrap(), (1, 3));
        let commands = mongo.commands();
        if crate::domain::administration::Stats::telemetry_settings().enabled {
            let stream = recorder.await.unwrap();
            assert!(stream[0].iter().any(|arg| arg.contains("notification.tokens.removed")));
        } else {
            recorder.abort();
        }
        let kept = update(&commands[3]).get_document("$set").unwrap().get_array("devices").unwrap();
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].as_document().unwrap().get_str("firebaseToken").ok(), Some("ok"));
        assert_eq!(kept[1].as_document().unwrap().get_str("firebaseToken").ok(), Some("other"));
    }

    #[tokio::test]
    async fn unavailable_provider_and_missing_responses_leave_the_batch_pending() {
        let (mut item, profile) = planned(&["token"]);
        let users = cursor("users", vec![profile]);
        let empty = cursor("deploymentConfigurations", vec![]);
        let (mongo, w) = worker(vec![users.clone(), users.clone(), users.clone(), empty.clone(),
            users.clone(), empty.clone(), empty, users]).await;
        let f = Provider::default();
        f.reply(&[], true);
        f.reply(&[], false);
        assert!(w.deliver_with(&item, &f).await.is_err());
        assert!(w.deliver_with(&item, &f).await.is_err());
        assert!(w.deliver(&item).await.is_err());
        item.delivery_strategy = "multicast".into();
        assert!(w.deliver(&item).await.is_err());
        item.delivery_strategy = "topic".into();
        item.topic_name = " news ".into();
        item.title = "Title".into();
        assert!(w.deliver(&item).await.is_err());
        assert_eq!(w.deliver_with(&item, &f).await.unwrap(), (1, 0));
        item.topic_name.clear();
        item.firebase_delivery_requested = None;
        item.recipient_user_ids = vec!["owner".into()];
        f.reply(&[""], false);
        assert_eq!(w.deliver_with(&item, &f).await.unwrap(), (1, 0));
        assert_eq!(mongo.commands().len(), 9);
    }

    #[tokio::test]
    async fn huawei_failure_does_not_skip_other_providers_or_replay_confirmed_tokens() {
        let (mut item, profile) = planned(&["hms:target", "ios:phone"]);
        let users = cursor("users", vec![profile]);
        let progress = doc!{"completedPushHashes":[hash("ios:phone")]};
        let (mongo, mut w) = worker(vec![users.clone(), written(1), users.clone(),
            cursor("notificationOutbox", vec![progress]), users]).await;
        let f = Provider::default();
        f.reply(&[""], false);
        assert!(w.deliver_with(&item, &f).await.is_err());
        let (huawei, requests, server) = super::super::huawei_push_delivery::tests::fixture(vec![
            (200, r#"{"access_token":"mock","expires_in":300}"#.into()),
            (200, r#"{"code":"80000000"}"#.into()),
        ]).await;
        item.token_success_count = Some(1);
        w.huawei = Some(Arc::new(huawei));
        assert_eq!(w.deliver_with(&item, &f).await.unwrap(), (2, 0));
        server.abort();
        let body = serde_json::from_slice::<serde_json::Value>(&requests.lock().unwrap()[1].1).unwrap();
        assert_eq!(body["message"]["token"], serde_json::json!(["target"]));
        assert_eq!(*f.requests.lock().unwrap(), [vec!["ios:phone"]]);
        item.firebase_delivery_requested = None;
        item.token_success_count = None;
        item.recipient_user_ids = vec!["owner".into(), "missing".into()];
        assert_eq!(w.deliver_with(&item, &f).await.unwrap(), (0, 0));
        assert_eq!(update(&mongo.commands()[2]).get_document("$set").unwrap().get_i32("tokenSuccessCount").unwrap(), 1);
    }

    #[tokio::test]
    async fn malformed_progress_or_expired_lease_stops_delivery() {
        let (mut item, profile) = planned(&["one", "two"]);
        let users = cursor("users", vec![profile]);
        let f = Provider::default();
        item.token_success_count = Some(1);
        for rows in [vec![], vec![doc!{}], vec![doc!{"completedPushHashes":[null]}]] {
            let (_mongo, w) = worker(vec![users.clone(), cursor("notificationOutbox", rows)]).await;
            assert!(w.deliver_with(&item, &f).await.is_err());
        }
        assert!(f.requests.lock().unwrap().is_empty());
        item.token_success_count = None;
        let (_mongo, mut w) = worker(vec![users, written(0)]).await;
        w.chunk = 1;
        f.reply(&[""], false);
        assert!(w.deliver_with(&item, &f).await.is_err());
        assert_eq!(*f.requests.lock().unwrap(), [vec!["one"]]);
    }

    #[tokio::test]
    async fn delivery_window_and_next_retry_use_the_same_group_and_local_clock() {
        let due = |s: i64| cursor("notificationOutbox", vec![doc!{"due":mongodb::bson::DateTime::from_millis(s * 1000_i64)}]);
        let empty = cursor("notificationOutbox", vec![]);
        let (mongo, mut w) = worker(vec![empty.clone(), empty.clone(), empty.clone(),
            due(1), due(2), empty.clone(), due(0), due(60000), due(100)]).await;
        w.group = Some("group".into());
        w.parameters = Some(|_, group| Box::pin(async move {
            assert_eq!(group, Some("group"));
            Ok(doc!{"maxWorkers":3_i32,"maxRetries":8_i64,"initialBackoffSeconds":2.0,
                "firebaseWindowStartHour":9,"firebaseWindowEndHour":19})
        }));
        let mut policy = w.policy().await.unwrap();
        policy.zone = chrono_tz::UTC;
        assert_eq!((policy.workers, policy.retries, policy.backoff), (3, 8, Duration::seconds(2)));
        let day = OffsetDateTime::UNIX_EPOCH;
        assert_eq!(policy.opening(day), Some(day + Duration::hours(9)));
        assert_eq!(policy.opening(day + Duration::hours(19)), Some(day + Duration::hours(33)));
        assert!(policy.opening(day + Duration::hours(9)).is_none());
        assert_eq!(w.send_due(w.pending(), policy, day).await.unwrap(), 0);
        assert!(w.next(policy, day).await.unwrap().is_none());
        let after = |at: Instant| at.saturating_duration_since(Instant::now()).as_secs();
        assert!(after(w.next(policy, day).await.unwrap().unwrap()) <= 5);
        assert!((32398..=32400).contains(&after(w.next(policy, day).await.unwrap().unwrap())));
        assert!(after(w.next(policy, day + Duration::hours(10)).await.unwrap().unwrap()) <= 5);
        let filter = mongo.commands()[1].get_document("filter").unwrap().clone();
        assert_eq!(filter.get_bool("firebaseDeliveryRequested").unwrap(), false);
        assert_eq!(filter.get_str("baseGroupId").unwrap(), "group");
        policy.start = 19;
        policy.end = 7;
        assert!(policy.inside(20) && policy.inside(6) && !policy.inside(7));
        policy.end = 19;
        assert!((0..24).all(|hour| policy.inside(hour)));
    }

    #[tokio::test]
    async fn opening_uses_local_hour_across_clock_changes() {
        let (_mongo, w) = worker(vec![]).await;
        let mut p = w.policy().await.unwrap();
        p.zone = chrono_tz::Europe::Bratislava;
        p.start = 8;
        p.end = 18;
        let instant = |s: &str| OffsetDateTime::from_unix_timestamp(
            DateTime::parse_from_rfc3339(s).unwrap().timestamp(),
        ).unwrap();
        for (now, expected) in [
            ("2026-03-29T01:15:00+01:00", "2026-03-29T08:00:00+02:00"),
            ("2026-03-29T22:15:00+02:00", "2026-03-30T08:00:00+02:00"),
            ("2026-10-25T01:15:00+02:00", "2026-10-25T08:00:00+01:00"),
            ("2026-10-25T22:15:00+01:00", "2026-10-26T08:00:00+01:00"),
            ("2026-04-30T18:15:00+02:00", "2026-05-01T08:00:00+02:00"),
        ] {
            let at = instant(expected);
            assert_eq!(p.opening(instant(now)), Some(at));
            assert_eq!(p.opening(at - Duration::seconds(1)), Some(at));
            assert_eq!(p.opening(at), None);
        }
    }

    #[test]
    fn device_snapshot_rechecks_address_and_progress() {
        let phone = hash("ios:original");
        let item = Item {
            firebase_delivery_requested: Some(true),
            firebase_devices: [("u".to_owned(), [("phone".to_owned(), phone.clone())].into())]
                .into(),
            ..Default::default()
        };
        let targets = |token: &str, done: HashSet<String>| {
            let user = doc! {"locationCoordinates":{"latitude":48.12,"longitude":17.10},"devices":[{"deviceId":"phone","platform":"ios-native","firebaseToken":token,"notificationsEnabled":true}]};
            Worker::destinations(
                &item,
                &["u".into()],
                &[(
                    "u".into(),
                    crate::domain::accounts::repository::notification_profiles::recipient(&user),
                )]
                .into(),
                &done,
            )[2]
            .len()
        };
        assert_eq!(targets("original", HashSet::new()), 1);
        assert_eq!(targets("original", [phone].into()), 0);
        assert_eq!(targets("rotated", HashSet::new()), 0);
    }
}
