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
            PushMessage, PushMulticast, Runtime, WebPush, service::DeploymentFirebaseRuntime,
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
    let icon = |v: String| match v.trim_start_matches('/').to_ascii_lowercase().as_str() {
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
    async fn batch(&self, item: &Item, provider: usize, tokens: &[String]) -> Result<Batch, Error> {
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
        let firebase = self.firebase.messaging(self.registry.demo).await?;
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
            firebase.send_all(&messages).await?
        } else {
            firebase
                .send_multicast(&PushMulticast {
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
        if item.firebase_delivery_requested == Some(false) {
            return Ok((0, 0));
        }
        if item.delivery_strategy == "topic" && !item.topic_name.trim().is_empty() {
            let (data, web) = payload(item);
            self.firebase
                .messaging(self.registry.demo)
                .await?
                .send(&PushMessage {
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
                let result = match self.batch(item, provider, chunk).await {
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
use futures_util::{StreamExt, TryStreamExt, stream};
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
        let midnight = local.date_naive().and_hms_opt(0, 0, 0)?;
        let mut at = resolve_local_time(midnight, self.zone, None)?
            + chrono::Duration::hours(i64::from(self.start));
        if at <= local {
            let next = at.with_timezone(&self.zone).naive_local() + chrono::Duration::days(1);
            at = resolve_local_time(next, self.zone, None)?;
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
        let results=stream::iter(candidates).map(|row|{
 let mut claim=filter.clone();
 let stamp=&stamp;
 async move{
 let Some(id)=row.get("_id") else{return Ok::<i32,Error>(0)};
 claim.insert("_id",id.clone());
 let update=doc!{"$set":{"status":"running","startedDate":stamp,"updatedDate":stamp,"lockedUntil":iso(OffsetDateTime::now_utc()+p.lease)}};
 let Some(item)=self.registry.db.collection::<Item>(Item::COLLECTION).find_one_and_update(claim,update).return_document(ReturnDocument::After).await? else{return Ok(0)};
 self.process(item,p).await?;
 Ok(1)
 }
 }).buffer_unordered(p.workers).collect::<Vec<_>>().await;
        results.into_iter().sum()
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
