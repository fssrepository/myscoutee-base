use super::{integration_settings::Config, mcp_events::CALLBACKS};
use crate::{
    common::{
        OwnerQuery,
        bootstrap::{Error, env_or},
        changes::{Changes, Subscription},
        iso, parse_exact_instant,
    },
    domain::{
        accounts::{AccountLogin, service::account_job_scopes::matching_owners},
        integrations::{
            IntegrationWebhookDelivery as Delivery,
            service::{mcp_event_callback::DeliveryPermit, mcp_events::deliver},
        },
        notifications::service::notification_rule_registry::{
            JobAdmission, NotificationRuleRegistry,
        },
    },
};
use futures_util::future::BoxFuture;
use mongodb::{
    Collection,
    bson::{Document, doc},
    options::ReturnDocument,
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use tokio::{sync::Semaphore, time::Instant};

#[derive(Clone, Copy)]
pub struct Watch {
    pub configure: fn(
        mongodb::Database,
        crate::domain::integrations::IntegrationClientIdentity,
        serde_json::Value,
    ) -> BoxFuture<'static, Result<serde_json::Value, axum::http::StatusCode>>,
    pub send: for<'a> fn(&'a mongodb::Database, &'a Delivery) -> BoxFuture<'a, Result<u16, Error>>,
}
pub const JOB: &str = "integration-webhooks";
pub type Retain =
    Arc<dyn Fn(String, Option<String>, i32) -> BoxFuture<'static, Result<(), Error>> + Send + Sync>;
#[derive(Clone)]
pub struct Worker {
    pub registry: Arc<NotificationRuleRegistry>,
    login: Arc<AccountLogin>,
    config: Config,
    slots: Arc<Semaphore>,
    batch: usize,
    retain: Option<Retain>,
}

pub fn workers(
    login: &Arc<AccountLogin>,
    registries: &[Arc<NotificationRuleRegistry>],
    config: Config,
) -> Vec<Worker> {
    let setting = |key: &str, limit: usize| {
        env_or(&format!("INTEGRATION_WEBHOOK_{key}"), "100")
            .parse::<usize>()
            .unwrap_or(100)
            .clamp(1, limit)
    };
    let slots = Arc::new(Semaphore::new(setting("MAX_WORKER_COUNT", 100)));
    let batch = setting("DELIVERY_BATCH_SIZE", 1000);
    registries
        .iter()
        .map(|registry| Worker {
            registry: registry.clone(),
            login: login.clone(),
            config,
            slots: slots.clone(),
            batch,
            retain: None,
        })
        .collect()
}

impl Worker {
    fn rows(&self) -> Collection<Delivery> {
        self.registry.db.collection(Delivery::COLLECTION)
    }
    pub fn watch(mut self, changes: &Changes, retain: Option<Retain>) {
        self.retain = retain;
        changes.watch(Subscription {
            name: JOB,
            collections: vec![Delivery::COLLECTION],
            fields: vec!["status", "nextAttemptAtIso"],
            before_wakeup: None,
            disconnect: None,
            run: Arc::new(move || {
                let worker = self.clone();
                Box::pin(async move {
                    worker
                        .wake()
                        .await
                        .map_err(|e| mongodb::error::Error::custom(e.to_string()))
                })
            }),
        })
    }
    fn candidates(&self) -> Document {
        if self.retain.is_none() {
            doc! {"protocol":"mcp-events","status":{"$in":["PENDING","RETRY","SENDING"]}}
        } else {
            doc! {"protocol":{"$in":["mcp-events","",null]},"$or":[{"status":{"$in":["PENDING","SENDING"]}},{"status":"RETRY","lastError":"throttled"}]}
        }
    }
    async fn wake(&self) -> Result<Option<Instant>, Error> {
        let now = OffsetDateTime::now_utc();
        let Some(next) = self
            .rows()
            .find_one(self.candidates())
            .projection(doc! {"nextAttemptAtIso":1})
            .sort(doc! {"nextAttemptAtIso":1})
            .await?
        else {
            return Ok(None);
        };
        if let Some(at) = parse_exact_instant(&next.next_attempt_at_iso)
            && at > now
        {
            return Ok(Some(Instant::now() + (at - now).unsigned_abs()));
        }
        for job in self.registry.configured_groups(JOB).await? {
            if self.slots.available_permits() == 0 {
                break;
            }
            let Some(run) = job
                .begin(
                    JobAdmission::Scheduled,
                    "Scheduled integration delivery started.",
                    JOB,
                    now,
                )
                .await?
            else {
                continue;
            };
            match self.dispatch(job.group, now).await {
                Ok(n) => {
                    run.finish(n, "completed", "Processed pending integration deliveries.")
                        .await?;
                }
                Err(e) => {
                    let _ = run
                        .finish(0, "failed", "Integration delivery failed.")
                        .await;
                    return Err(e);
                }
            }
        }
        Ok(Some(Instant::now() + std::time::Duration::from_secs(1)))
    }
    async fn dispatch(&self, group: Option<String>, now: OffsetDateTime) -> Result<i32, Error> {
        let limit = self.batch.min(self.slots.available_permits());
        if limit == 0 {
            return Ok(0);
        }
        let mut due = self.candidates();
        due.insert("nextAttemptAtIso", doc! {"$lte":iso(now)});
        let rows = self.rows();
        let items = OwnerQuery {
            filter: due.clone(),
            sort: doc! {"createdAtIso":1},
            skip: 0,
            limit,
        }
        .find(
            &rows,
            |row| row.owner_user_id.as_str(),
            |ids| {
                matching_owners(
                    &self.registry.db,
                    self.login.notifications,
                    group.as_deref(),
                    ids,
                )
            },
        )
        .await?;
        let mut count = 0;
        for row in items {
            let permit = if row.protocol == "mcp-events" {
                let Some(p) = CALLBACKS.reserve_delivery() else {
                    continue;
                };
                Some(p)
            } else {
                None
            };
            let Ok(slot) = self.slots.clone().try_acquire_owned() else {
                break;
            };
            let expired = self.retain.is_some() && row.status == "SENDING";
            let mut claim = due.clone();
            claim.insert("_id", row.id);
            claim.insert("status", row.status);
            let lease = iso(OffsetDateTime::now_utc() + Duration::minutes(1));
            let Some(mut item) = rows
                .find_one_and_update(
                    claim,
                    doc! {"$set":{"status":"SENDING","nextAttemptAtIso":lease}},
                )
                .return_document(ReturnDocument::After)
                .await?
            else {
                continue;
            };
            count += 1;
            let worker = self.clone();
            let scope = group.clone();
            tokio::spawn(async move {
                let _slot = slot;
                if worker
                    .process(&mut item, scope, permit, expired, false)
                    .await
                    .is_err()
                {
                    eprintln!("Could not persist integration delivery result")
                }
            });
        }
        Ok(count)
    }
    pub async fn retry(&self, row: &mut Delivery) -> Result<(), Error> {
        self.process(row, None, None, false, true).await
    }
    async fn process(
        &self,
        row: &mut Delivery,
        group: Option<String>,
        permit: Option<DeliveryPermit<'_>>,
        expired: bool,
        retry: bool,
    ) -> Result<(), Error> {
        let response = if expired {
            Ok(0)
        } else if row.protocol != "mcp-events" {
            match self.config.webhook {
                Some(hooks) => (hooks.send)(&self.registry.db, row).await,
                None => Ok(0),
            }
        } else {
            deliver(
                &self.login,
                &self.registry.db,
                self.registry.demo,
                self.config.workspace,
                self.config.event_ownership,
                &CALLBACKS,
                row,
                permit,
            )
            .await
        };
        let outcome = delivery_outcome(
            response,
            row.attempt_count.unwrap_or_default(),
            expired,
            retry,
            self.retain.is_some() || retry,
            row.protocol == "mcp-events",
            OffsetDateTime::now_utc(),
        );
        let mut filter = doc! {"_id":&row.id};
        if !retry {
            filter.insert("status", "SENDING");
            filter.insert("nextAttemptAtIso", &row.next_attempt_at_iso);
            if outcome.status == "RETRY"
                && outcome.last_error != "throttled"
                && let Some(retain) = &self.retain
            {
                retain(row.id.clone(), group, outcome.attempt_count.unwrap_or(1)).await?;
            }
        }
        let mut fields = doc! {"status":&outcome.status,"attemptCount":outcome.attempt_count,"lastError":&outcome.last_error};
        if outcome.status == "SENT" {
            fields.insert("lastError", mongodb::bson::Bson::Null);
            fields.insert("sentAtIso", &outcome.sent_at_iso);
        } else {
            fields.insert(
                "nextAttemptAtIso",
                (!outcome.next_attempt_at_iso.is_empty()).then_some(outcome.next_attempt_at_iso),
            );
        }
        self.rows().update_one(filter, doc! {"$set":fields}).await?;
        row.status = outcome.status;
        row.attempt_count = outcome.attempt_count;
        row.last_error = outcome.last_error;
        Ok(())
    }
}

fn delivery_outcome(
    response: Result<u16, Error>,
    attempts: i32,
    expired: bool,
    retry: bool,
    backend: bool,
    mcp: bool,
    now: OffsetDateTime,
) -> Delivery {
    let mut out = Delivery {
        attempt_count: Some(attempts),
        status: "RETRY".into(),
        ..Default::default()
    };
    if response
        .as_ref()
        .is_err_and(|e| e.to_string() == "throttled")
    {
        out.last_error = if retry {
            "retry_worker_throttled"
        } else {
            "throttled"
        }
        .into();
        out.next_attempt_at_iso = iso(now + Duration::seconds(1));
        return out;
    }
    let count = attempts.saturating_add(1);
    if backend {
        out.attempt_count = Some(count)
    }
    match response {
        _ if expired => out.last_error = "OutcomeUnknown".into(),
        Err(_) => out.last_error = "IOException".into(),
        Ok(0) => {
            out.status = "FAILED".into();
            out.last_error = "subscription_inactive".into();
            return out;
        }
        Ok(200..=299) => {
            out.status = "SENT".into();
            out.sent_at_iso = iso(now);
            return out;
        }
        Ok(status) => {
            out.last_error = format!("http_{status}");
            if mcp && (400..500).contains(&status) && status != 429 {
                out.status = "FAILED".into();
                return out;
            }
        }
    }
    out.attempt_count = Some(count);
    if count >= 3 {
        out.status = "FAILED".into();
        return out;
    }
    let delay = if backend {
        let ms = env_or("OUTBOUND_RETRY_INITIAL_DELAY_MS", "60000")
            .parse::<i64>()
            .unwrap_or(60000);
        Duration::milliseconds(ms.saturating_mul(1 << (count - 1).max(0)))
    } else {
        Duration::seconds(if count <= 1 { 5 } else { 30 })
    };
    out.next_attempt_at_iso = iso(now + delay);
    out
}

#[test]
fn integration_delivery_attempts() {
    let now = OffsetDateTime::UNIX_EPOCH;
    for (attempts, seconds) in [(0, 5), (1, 30)] {
        let result = delivery_outcome(Ok(429), attempts, false, false, false, true, now);
        assert_eq!(result.status, "RETRY");
        assert_eq!(
            result.next_attempt_at_iso,
            iso(now + Duration::seconds(seconds))
        );
    }
    assert_eq!(
        delivery_outcome(Ok(410), 0, false, false, false, true, now).status,
        "FAILED"
    );
    assert_eq!(
        delivery_outcome(Ok(503), 2, false, false, false, true, now).status,
        "FAILED"
    );
    let local = delivery_outcome(Err("throttled".into()), 1, false, true, true, true, now);
    assert_eq!(local.attempt_count, Some(1));
    assert_eq!(local.last_error, "retry_worker_throttled");
}
