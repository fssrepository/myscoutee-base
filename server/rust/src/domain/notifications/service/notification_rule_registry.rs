use crate::common::iso;
use mongodb::{
    Database,
    bson::{Document, doc},
};
use time::OffsetDateTime;

// Each group has an independent pending count, including the default group.
pub async fn adjust_pending_count(
    db: &Database,
    group: Option<&str>,
    rule: &str,
    delta: i32,
    unit: &str,
) -> mongodb::error::Result<()> {
    if rule.is_empty() || delta == 0 {
        return Ok(());
    }
    let unit = if unit.is_empty() { "records" } else { unit };
    let update = vec![
        doc! {"$set":{"runState":{"$ifNull":["$runState",{}]}}},
        doc! {"$set":{
        "runState.pendingCount":{"$max":[0,{"$add":[{"$ifNull":["$runState.pendingCount",0]},delta]}]},
        "runState.pendingCountUnit":unit,
        "runState.pendingCountUpdatedAtIso":iso(OffsetDateTime::now_utc())
        }},
    ];
    db.collection::<Document>("notificationRuleConfigs")
        .update_one(doc! {"baseGroupId":group,"ruleKey":rule}, update)
        .await?;
    Ok(())
}

impl super::notification_outbox::Outbox<'_> {
    pub(super) async fn refresh_pending(&self, now: &str) -> mongodb::error::Result<()> {
        let count = self
            .db
            .collection::<Document>("notificationOutbox")
            .count_documents(doc! {"baseGroupId":self.group,"status":{"$in":["pending","running"]}})
            .await?
            .min(i32::MAX as u64) as i32;
        let unit = "admin.jobs.rule.notification.outbox";
        self.db.collection::<Document>("notificationRuleConfigs")
 .update_one(doc!{"baseGroupId":self.group,"ruleKey":"notification-outbox","$or":[{"runState.pendingCount":{"$ne":count}},{"runState.pendingCountUnit":{"$ne":unit}}]},
 doc!{"$set":{"runState.pendingCount":count,"runState.pendingCountUnit":unit,"runState.pendingCountUpdatedAtIso":now}}).await?;
        Ok(())
    }
}

use super::notification_rule_schedule::{is_scheduled_rule_due, last_run};
use crate::{
    common::{
        changes::{Changes, Subscription},
        first_non_blank,
        redis::Client,
    },
    domain::{
        administration::{AdminTelemetryEvent, service::admin_telemetry},
        notifications::NotificationRuleConfig as Rule,
    },
};
use futures_util::TryStreamExt;
use mongodb::{
    Collection,
    error::Result,
    options::{ReturnDocument, UpdateModifications},
};
use std::{
    collections::{BTreeMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::{Mutex, broadcast};

type Snapshot = Arc<Vec<Rule>>;

pub struct NotificationRuleRegistry {
    pub db: Database,
    pub(super) redis: Client,
    pub demo: bool,
    clear_retry: bool,
    events: broadcast::Sender<Arc<Rule>>,
    generation: AtomicU64,
    edits: Mutex<()>,
    snapshot: Mutex<Option<(u64, Snapshot)>>,
}

impl NotificationRuleRegistry {
    pub fn watch(
        db: Database,
        changes: &Changes,
        redis: Client,
        demo: bool,
        clear_retry: bool,
    ) -> Arc<Self> {
        let registry = Arc::new(Self {
            db,
            redis,
            demo,
            clear_retry,
            events: broadcast::channel(32).0,
            generation: AtomicU64::new(0),
            edits: Mutex::new(()),
            snapshot: Mutex::new(None),
        });
        let weak = Arc::downgrade(&registry);
        let invalidation = weak.clone();
        let invalidate = Arc::new(move || {
            if let Some(r) = invalidation.upgrade() {
                r.generation.fetch_add(1, Ordering::AcqRel);
            }
        });
        let mut sub = Subscription::cache("job-schedules", vec![Rule::COLLECTION], move || {
            let registry = weak.upgrade();
            async move {
                if let Some(r) = registry {
                    r.schedules().await?;
                }
                Ok(())
            }
        });
        sub.fields = vec![
            "baseGroupId",
            "ruleKey",
            "enabled",
            "triggerKind",
            "timing",
            "scheduleSlots",
            "runState.lastRunAtIso",
            "runState.scheduleStartsAtIso",
        ];
        sub.before_wakeup = Some(invalidate.clone());
        sub.disconnect = Some(invalidate);
        changes.watch(sub);
        registry
    }
    fn collection(&self) -> Collection<Rule> {
        self.db.collection(Rule::COLLECTION)
    }
    // Include disabled and non-scheduled rules, unlike the worker snapshot.
    pub async fn rules(&self, group: Option<&str>) -> Result<Vec<Rule>> {
        let mut rules: Vec<Rule> = self
            .collection()
            .find(doc! {"baseGroupId":group})
            .await?
            .try_collect()
            .await?;
        rules.retain(|rule| !rule.rule_key.trim().is_empty());
        rules.sort_by(|a, b| {
            a.priority
                .unwrap_or(1000)
                .cmp(&b.priority.unwrap_or(1000))
                .then_with(|| a.rule_key.trim().cmp(b.rule_key.trim()))
        });
        Ok(rules)
    }

    // Unknown keys fail in input order. Earlier writes are retained, just as in Java.
    pub async fn save_rules(
        &self,
        group: Option<&str>,
        incoming: Vec<Rule>,
        actor: &str,
        manageable: fn(&str) -> bool,
    ) -> std::result::Result<bool, crate::common::bootstrap::Error> {
        if incoming.is_empty() {
            return Ok(true);
        }
        let _edits = self.edits.lock().await;
        let mut current: BTreeMap<_, _> = self
            .rules(group)
            .await?
            .into_iter()
            .map(|r| (r.rule_key.trim().to_owned(), r))
            .collect();
        let now = iso(OffsetDateTime::now_utc());
        let user = first_non_blank([actor, "notification-registry"]).unwrap();
        for src in incoming {
            let key = src.rule_key.trim().to_owned();
            if key.is_empty() {
                continue;
            }
            let Some(stored) = current.get(&key) else {
                return Ok(false);
            };
            let reactivated = stored.enabled == Some(false) && src.enabled == Some(true)
                && stored.run_state.as_ref().is_some_and(|s| s.schedule_starts_at_iso.is_some());
            let mut fields =
                super::notification_rule_edit::editable_fields(stored, src, manageable(&key))?;
            if reactivated {
                fields.insert("runState.scheduleStartsAtIso", &now);
            }
            fields.insert("updatedDate", &now);
            fields.insert("updatedUser", user);
            let result = self
                .collection()
                .find_one_and_update(
                    doc! {"baseGroupId":group,"ruleKey":&key},
                    doc! {"$set":fields},
                )
                .return_document(ReturnDocument::After)
                .await;
            self.generation.fetch_add(1, Ordering::AcqRel);
            let Some(saved) = result? else {
                return Ok(false);
            };
            current.insert(key, saved);
        }
        self.schedules().await?;
        Ok(true)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<Rule>> {
        self.events.subscribe()
    }
    pub fn broadcast(&self, rule: &Rule) {
        if self.events.receiver_count() != 0 {
            let _ = self.events.send(Arc::new(rule.clone()));
        }
    }
    // Invalidation can arrive while a database read is pending.
    async fn schedules(&self) -> Result<Snapshot> {
        let mut snapshot = self.snapshot.lock().await;
        loop {
            let revision = self.generation.load(Ordering::Acquire);
            if let Some((rev, items)) = snapshot.as_ref()
                && *rev == revision
            {
                return Ok(items.clone());
            }
            let items=Arc::new(self.collection().find(doc!{}).projection(doc!{"ruleKey":1,"baseGroupId":1,"triggerKind":1,"enabled":1,"timing":1,"scheduleSlots":1,"runState.lastRunAtIso":1,"runState.scheduleStartsAtIso":1}).await?.try_collect::<Vec<_>>().await?);
            if revision != self.generation.load(Ordering::Acquire) {
                continue;
            }
            *snapshot = Some((revision, items.clone()));
            return Ok(items);
        }
    }
    pub async fn configured_groups(self: &Arc<Self>, key: &str) -> Result<Vec<JobRule>> {
        let mut seen = HashSet::new();
        Ok(self
            .schedules()
            .await?
            .iter()
            .filter(|s| s.rule_key == key && seen.insert(s.base_group_id.clone()))
            .map(|s| JobRule {
                registry: self.clone(),
                key: key.into(),
                group: s.base_group_id.clone(),
            })
            .collect())
    }
}

#[derive(Clone)]
pub struct JobRule {
    pub registry: Arc<NotificationRuleRegistry>,
    pub key: String,
    pub group: Option<String>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum JobAdmission {
    Scheduled,
    Queued,
    Manual,
}
pub struct JobRun {
    pub job: JobRule,
    pub started: OffsetDateTime,
    pub actor: String,
    pub config: Rule,
}
impl JobRule {
    fn filter(&self) -> Document {
        doc! {"baseGroupId":self.group.as_deref(),"ruleKey":&self.key}
    }
    pub async fn find(&self) -> Result<Option<Rule>> {
        self.registry.collection().find_one(self.filter()).await
    }
    async fn update(
        &self,
        filter: Document,
        update: impl Into<UpdateModifications>,
    ) -> Result<Option<Rule>> {
        let saved = self
            .registry
            .collection()
            .find_one_and_update(filter, update)
            .return_document(ReturnDocument::After)
            .await?;
        if let Some(rule) = &saved {
            self.registry.broadcast(rule);
        }
        Ok(saved)
    }
    pub async fn due(&self, started: OffsetDateTime) -> Result<bool> {
        Ok(self
            .registry
            .schedules()
            .await?
            .iter()
            .find(|r| r.rule_key == self.key && r.base_group_id == self.group)
            .is_some_and(|r| is_scheduled_rule_due(r, started)))
    }
    pub async fn begin(
        &self,
        mode: JobAdmission,
        detail: &str,
        actor: &str,
        started: OffsetDateTime,
    ) -> Result<Option<JobRun>> {
        if mode == JobAdmission::Scheduled && !self.due(started).await? {
            return Ok(None);
        }
        let mut filter = self.filter();
        if mode != JobAdmission::Manual {
            let Some(rule) = self.find().await? else {
                return Ok(None);
            };
            if rule.enabled != Some(true)
                || mode == JobAdmission::Scheduled && !is_scheduled_rule_due(&rule, started)
            {
                return Ok(None);
            }
            filter.insert("enabled", true);
            let last = last_run(&rule);
            if last.is_empty() {
                filter.insert("runState.lastRunAtIso", doc! {"$in":[null,""]});
            } else {
                filter.insert("runState.lastRunAtIso", last);
            }
        }
        let now = OffsetDateTime::now_utc();
        filter.insert(
            "$or",
            vec![
                doc! {"runState.currentStatus":{"$ne":"running"}},
                doc! {"runState.startedAtIso":null},
                doc! {"runState.startedAtIso":{"$lte":iso(now-time::Duration::hours(2))}},
            ],
        );
        let actor = first_non_blank([actor]).unwrap_or("notification-registry");
        let detail = first_non_blank([detail]).unwrap_or("Starting scheduled process.");
        let mut update = doc! {"$set":{
        "runState.currentStatus":"running","runState.progressPercent":0,
        "runState.progressDetail":detail,"runState.startedAtIso":iso(started),
        "runState.finishedAtIso":"","runState.durationMillis":0_i64,
        "updatedDate":iso(now),"updatedUser":actor}};
        if self.registry.clear_retry {
            update.insert("$unset", doc! {"runState.lastRetryAttempt":""});
        }
        let Some(config) = self.update(filter, update).await? else {
            return Ok(None);
        };
        let run = JobRun {
            job: self.clone(),
            actor: actor.into(),
            started,
            config,
        };
        run.record("started", BTreeMap::new()).await;
        Ok(Some(run))
    }
}
impl JobRun {
    fn trigger(&self) -> &'static str {
        if self.config.manual_run_enabled == Some(true) && self.actor != "scheduler" {
            "manual"
        } else {
            "scheduled"
        }
    }
    async fn record(&self, event: &str, mut tags: BTreeMap<String, String>) {
        if self.job.key == "admin-telemetry" && matches!(event, "started" | "completed") {
            return;
        }
        tags.insert("trigger".into(), self.trigger().into());
        let r = &self.job.registry;
        admin_telemetry::record(
            &r.redis,
            r.demo,
            self.job.group.as_deref(),
            AdminTelemetryEvent {
                event_key: format!("jobs.run.{event}"),
                domain: "jobs".into(),
                entity_id: self.job.key.clone(),
                actor_user_id: self.actor.clone(),
                tags,
                ..Default::default()
            },
        )
        .await
    }
    fn owner(&self) -> Document {
        let mut filter = self.job.filter();
        filter.insert("runState.startedAtIso", iso(self.started));
        filter.insert("runState.currentStatus", "running");
        filter
    }
    pub async fn progress(&self, percent: i32, detail: &str) -> Result<()> {
        let detail = first_non_blank([detail]).unwrap_or("Scheduled process is running.");
        self.job.update(self.owner(),doc!{"$set":{"runState.progressPercent":percent.clamp(0,99),"runState.progressDetail":detail,"updatedDate":iso(OffsetDateTime::now_utc()),"updatedUser":&self.actor}}).await?;
        Ok(())
    }
    pub async fn claim_pending(&self) -> Result<i32> {
        let stamp = iso(self.started);
        let same = doc! {"$eq":["$runState.pendingClaimStartedAtIso",&stamp]};
        let old = doc! {"$ifNull":["$runState.pendingClaimedCount",0]};
        let pending = doc! {"$ifNull":["$runState.pendingCount",0]};
        let fields = doc! {
        "runState.pendingClaimedCount":{"$cond":[same.clone(),old.clone(),{"$add":[pending.clone(),old]}]},
        "runState.pendingCount":{"$cond":[same,pending,0]},
        "runState.pendingClaimStartedAtIso":stamp,"runState.pendingCountUpdatedAtIso":iso(OffsetDateTime::now_utc())
        };
        let saved = self
            .job
            .update(self.owner(), vec![doc! {"$set":fields}])
            .await?;
        Ok(saved
            .and_then(|r| r.run_state?.pending_claimed_count)
            .unwrap_or_default()
            .max(0))
    }
    pub async fn restore_pending(&self, unit: &str) -> Result<()> {
        let mut filter = self.owner();
        filter.insert("runState.pendingClaimStartedAtIso", iso(self.started));
        let fields = doc! {
        "runState.pendingCount":{"$add":[{"$ifNull":["$runState.pendingCount",0]},{"$ifNull":["$runState.pendingClaimedCount",0]}]},
        "runState.pendingClaimedCount":0,"runState.pendingCountUnit":first_non_blank([unit]).unwrap_or("records"),
        "runState.pendingCountUpdatedAtIso":iso(OffsetDateTime::now_utc())};
        self.job
            .registry
            .collection()
            .update_one(filter, vec![doc! {"$set":fields}])
            .await?;
        Ok(())
    }
    pub async fn finish(&self, count: i32, status: &str, detail: &str) -> Result<Option<Rule>> {
        let now = OffsetDateTime::now_utc();
        let finished = iso(now);
        let started = iso(self.started);
        let elapsed = ((now.unix_timestamp_nanos().div_euclid(1_000_000)
            - self.started.unix_timestamp_nanos().div_euclid(1_000_000))
            as i64)
            .max(0);
        let count = count.max(0);
        let status = first_non_blank([status]).unwrap_or("completed");
        let detail = detail.trim();
        let mut fields = doc! {
        "runState.currentStatus":status,"runState.progressPercent":100,"runState.progressDetail":detail,
        "runState.finishedAtIso":&finished,"runState.durationMillis":elapsed,"runState.lastRunAtIso":&finished,
        "runState.lastRunCount":count,"runState.lastRunStatus":status,"runState.lastRunDetail":detail,"runState.lastRunUser":&self.actor,
        "updatedDate":&finished,"updatedUser":&self.actor};
        if status == "completed" {
            fields.insert("runState.pendingClaimedCount", 0);
        }
        let entry = doc! {"id":uuid::Uuid::new_v4().to_string(),"trigger":self.trigger(),"runnerUser":&self.actor,"startedAtIso":&started,
        "finishedAtIso":&finished,"durationMillis":elapsed,"processedCount":count,"status":status,"detail":detail};
        let update =
            doc! {"$set":fields,"$push":{"runHistory":{"$each":[entry],"$position":0,"$slice":12}}};
        let Some(saved) = self.job.update(self.owner(), update).await? else {
            return Ok(self.job.find().await?.filter(|r| {
                r.run_state
                    .as_ref()
                    .is_some_and(|s| s.started_at_iso == started && s.current_status == status)
            }));
        };
        self.job.registry.generation.fetch_add(1, Ordering::AcqRel);
        let terminal = match status.to_ascii_lowercase().as_str() {
            "skipped" => "skipped",
            "failed" => "failed",
            _ => "completed",
        };
        self.record(
            terminal,
            BTreeMap::from([
                ("status".into(), terminal.into()),
                ("processedCount".into(), count.to_string()),
                ("durationMillis".into(), elapsed.to_string()),
            ]),
        )
        .await;
        Ok(Some(saved))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    #[tokio::test]
    async fn only_reactivation_resets_imported_schedules() {
        for (before, after, imported, restart) in [
            (false, true, true, true), (false, true, false, false),
            (true, true, true, false), (false, false, true, false),
        ] {
            let mut current = doc!{"ruleKey":"weekly","enabled":before};
            if imported {
                current.insert("runState", doc!{"scheduleStartsAtIso":""});
            }
            let mongo = Mongo::new(vec![
                cursor(Rule::COLLECTION, vec![current]),
                doc!{"ok":1,"value":{"ruleKey":"weekly","enabled":after}},
                cursor(Rule::COLLECTION, vec![]),
            ]).await;
            let registry = NotificationRuleRegistry::watch(mongo.db.clone(), &Changes::default(),
                Client::new("127.0.0.1:0").unwrap(), false, false);
            let change = Rule { rule_key:" weekly ".into(), enabled:Some(after), ..Default::default() };
            assert!(registry.save_rules(None, vec![change], "actor", |_| true).await.unwrap());
            let commands = mongo.commands();
            let set = commands[1].get_document("update").unwrap().get_document("$set").unwrap();
            assert_eq!(set.get_bool("enabled"), Ok(after));
            assert_eq!(set.get("runState.scheduleStartsAtIso"), if restart {set.get("updatedDate")} else {None});
            assert_eq!(commands[2].get_document("projection").unwrap().get_i32("runState.scheduleStartsAtIso"), Ok(1));
        }
    }
}
