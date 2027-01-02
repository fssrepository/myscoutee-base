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

    fn rows(rules: Vec<Document>) -> Document {
        cursor(Rule::COLLECTION, rules)
    }

    fn failure() -> Document {
        doc!{"ok":0,"code":13,"errmsg":"denied"}
    }

    fn saved(rule: Document) -> Document {
        doc!{"ok":1,"value":rule}
    }

    fn written() -> Document {
        doc!{"ok":1,"n":1,"nModified":1}
    }

    fn fixture(mongo: &Mongo) -> JobRule {
        JobRule {
            registry: NotificationRuleRegistry::watch(mongo.db.clone(), &Changes::default(),
                Client::new("127.0.0.1:0").unwrap(), false, true),
            key: "admin-telemetry".into(),
            group: Some("group".into()),
        }
    }

    fn write(command: &Document) -> &Document {
        command.get_array("updates").unwrap()[0].as_document().unwrap()
    }

    #[tokio::test]
    async fn polling_uses_one_registry_per_database_and_reloads_invalidated_schedules() {
        use crate::common::bootstrap::Databases;
        use crate::domain::notifications::service::scheduled_jobs;
        for shared in [true, false] {
            let rule = doc!{"ruleKey":"digest", "baseGroupId":"group"};
            let mongo = Mongo::new(vec![
                failure(), rows(vec![rule.clone(), rule, doc!{"ruleKey":"digest"}, doc!{"ruleKey":"other"}]),
                rows(vec![]), rows(vec![]),
            ]).await;
            let db = Databases {
                real: mongo.db.clone(), demo: mongo.db.clone(), shared,
                changes: Default::default(), demo_changes: Default::default(),
                redis: Client::new("127.0.0.1:0").unwrap(),
            };
            let registries = scheduled_jobs(&db, false);
            assert_eq!(registries.len(), if shared {1} else {2});
            assert!(!registries[0].demo);
            if !shared { assert!(registries[1].demo); }
            let sub = db.changes.subscription("job-schedules").unwrap();
            assert!(sub.fields.contains(&"runState.scheduleStartsAtIso"));
            assert!((sub.run)().await.is_err());
            (sub.run)().await.unwrap();
            let registry = &registries[0];
            let groups = registry.configured_groups("digest").await.unwrap();
            assert_eq!(groups.len(), 2);
            assert_eq!(groups[0].group.as_deref(), Some("group"));
            assert!(groups[1].group.is_none());
            drop(groups);
            (sub.before_wakeup.as_ref().unwrap())();
            assert!(registry.configured_groups("digest").await.unwrap().is_empty());
            (sub.disconnect.as_ref().unwrap())();
            (sub.run)().await.unwrap();
            drop(registries);
            (sub.disconnect.as_ref().unwrap())();
            (sub.run)().await.unwrap();
            assert_eq!(mongo.commands().len(), 4);
        }
    }

    #[tokio::test]
    async fn manual_run_owns_progress_pending_claim_and_bounded_history() {
        let reply = saved(doc!{"ruleKey":"admin-telemetry", "manualRunEnabled":true,
            "runState":{"pendingClaimedCount":7}});
        let mongo = Mongo::new(vec![reply.clone(), reply.clone(), reply.clone(), reply.clone(),
            written(), reply]).await;
        let job = fixture(&mongo);
        let mut events = job.registry.subscribe();
        let now = OffsetDateTime::now_utc();
        let run = job.begin(JobAdmission::Manual, "", "operator", now).await.unwrap().unwrap();
        assert_eq!(run.trigger(), "manual");
        assert_eq!(events.try_recv().unwrap().rule_key, "admin-telemetry");
        run.progress(-1, "").await.unwrap();
        run.progress(150, "almost").await.unwrap();
        assert_eq!(run.claim_pending().await.unwrap(), 7);
        run.restore_pending("").await.unwrap();
        assert!(run.finish(-3, "", " done ").await.unwrap().is_some());
        assert_eq!(job.registry.generation.load(Ordering::Acquire), 1);
        let cmds = mongo.commands();
        assert!(!cmds[0].get_document("query").unwrap().contains_key("enabled"));
        assert!(cmds[0].get_document("update").unwrap().get_document("$unset").unwrap()
            .contains_key("runState.lastRetryAttempt"));
        for index in [1, 2, 3, 5] {
            let query = cmds[index].get_document("query").unwrap();
            assert_eq!(query.get_str("baseGroupId"), Ok("group"));
            assert_eq!(query.get_str("runState.startedAtIso"), Ok(iso(now).as_str()));
            assert_eq!(query.get_str("runState.currentStatus"), Ok("running"));
        }
        let fields = |index: usize| cmds[index].get_document("update").unwrap().get_document("$set").unwrap();
        for (index, progress) in [(1, 0), (2, 99), (5, 100)] {
            assert_eq!(fields(index).get_i32("runState.progressPercent"), Ok(progress));
        }
        let restore = write(&cmds[4]);
        assert_eq!(restore.get_document("q").unwrap().get_str("runState.pendingClaimStartedAtIso"),
            Ok(iso(now).as_str()));
        assert_eq!(fields(5).get_i32("runState.lastRunCount"), Ok(0));
        assert_eq!(fields(5).get_i32("runState.pendingClaimedCount"), Ok(0));
        assert_eq!(fields(5).get_str("runState.lastRunDetail"), Ok("done"));
        assert_eq!(cmds[5].get_document("update").unwrap().get_document("$push").unwrap()
            .get_document("runHistory").unwrap().get_i32("$slice"), Ok(12));
    }

    #[tokio::test]
    async fn pending_counts_require_nonzero_deltas_and_a_current_claim() {
        let mongo = Mongo::new(vec![written(), written(), doc!{"ok":1,"value":null},
            saved(doc!{}), saved(doc!{"runState":{"pendingClaimedCount":-1}}), failure()]).await;
        for (key, delta, unit) in [("", 1, ""), ("digest", 0, ""), ("digest", -2, ""), ("digest", 1, "items")] {
            adjust_pending_count(&mongo.db, None, key, delta, unit).await.unwrap();
        }
        let run = JobRun { job: fixture(&mongo), started: OffsetDateTime::now_utc(),
            actor: "worker".into(), config: Rule::default() };
        for _ in 0..3 {
            assert_eq!(run.claim_pending().await.unwrap(), 0);
        }
        assert!(run.claim_pending().await.is_err());
        let commands = mongo.commands();
        for (cmd, unit) in commands.iter().zip(["records", "items"]) {
            let set = write(cmd).get_array("u").unwrap()[1].as_document().unwrap().get_document("$set").unwrap();
            assert_eq!(set.get_str("runState.pendingCountUnit"), Ok(unit));
        }
    }

    #[tokio::test]
    async fn invalidation_during_load_discards_stale_snapshot() {
        let mongo = Mongo::new(vec![rows(vec![doc!{"ruleKey":"old"}]), rows(vec![doc!{"ruleKey":"new"}])]).await;
        let changes = Changes::default();
        let registry = NotificationRuleRegistry::watch(mongo.db.clone(), &changes,
            Client::new("127.0.0.1:0").unwrap(), false, false);
        let sub = changes.subscription("job-schedules").unwrap();
        let mut read = Box::pin(registry.configured_groups("new"));
        // The current-thread loopback fixture cannot answer before we yield.
        assert!(futures_util::poll!(&mut read).is_pending());
        (sub.before_wakeup.unwrap())();
        assert_eq!(read.await.unwrap().len(), 1);
        assert!(registry.configured_groups("old").await.unwrap().is_empty());
        assert_eq!(mongo.commands().len(), 2);
    }

    #[tokio::test]
    async fn ordered_rules_retain_preceding_edits_when_a_key_is_unknown() {
        let entry = doc!{"ruleKey":"local","priority":1};
        let rules = rows(vec![doc!{"ruleKey":"z"}, entry.clone(), doc!{"ruleKey":"b","priority":1},
            doc!{"ruleKey":" "}]);
        let mongo = Mongo::new(vec![rules.clone(), rules, saved(entry)]).await;
        let registry = fixture(&mongo).registry;
        let group = Some("group");
        let ordered = registry.rules(group).await.unwrap();
        assert_eq!(ordered.iter().map(|r| r.rule_key.as_str()).collect::<Vec<_>>(), ["b","local","z"]);
        assert!(registry.save_rules(group, vec![], "", |_| true).await.unwrap());
        let changes = [" ", " local ", "missing"].map(|key| Rule {
            rule_key: key.into(), ..Default::default()
        });
        assert!(!registry.save_rules(group, changes.into(), " ", |_| true).await.unwrap());
        assert_eq!(registry.generation.load(Ordering::Acquire), 1);
        let commands = mongo.commands();
        let query = commands[2].get_document("query").unwrap();
        assert_eq!(query.get_str("baseGroupId"), Ok("group"));
        assert_eq!(query.get_str("ruleKey"), Ok("local"));
        let fields = commands[2].get_document("update").unwrap().get_document("$set").unwrap();
        assert_eq!(fields.get_str("updatedUser"), Ok("notification-registry"));
    }

    #[tokio::test]
    async fn save_reports_read_write_removal_and_reload_errors() {
        let entry = doc!{"ruleKey":"rule"};
        let current = rows(vec![entry.clone()]);
        for (replies, removed) in [
            (vec![failure()], false),
            (vec![current.clone(), failure()], false),
            (vec![current.clone(), doc!{"ok":1,"value":null}], true),
            (vec![current, saved(entry), failure()], false),
        ] {
            let count = replies.len();
            let mongo = Mongo::new(replies).await;
            let change = Rule { rule_key:"rule".into(), ..Default::default() };
            let result = fixture(&mongo).registry.save_rules(None, vec![change], "", |_| true).await;
            if removed { assert!(!result.unwrap()); } else { assert!(result.is_err()); }
            assert_eq!(mongo.commands().len(), count);
        }
    }

    #[tokio::test]
    async fn scheduled_claim_rechecks_the_current_rule_and_queued_claim_checks_last_run() {
        let start = OffsetDateTime::now_utc();
        let active = doc!{"ruleKey":"admin-telemetry", "baseGroupId":"group", "enabled":true,
            "triggerKind":"timed","timing":{"mode":"interval","time":"00:00"}};
        let current = doc!{"enabled":true,"runState":{"lastRunAtIso":"previous"}};
        for replies in [
            vec![rows(vec![doc!{"ruleKey":"other"}])],
            vec![rows(vec![active.clone()]), rows(vec![])],
            vec![rows(vec![active.clone()]), rows(vec![doc!{"enabled":false}])],
            vec![rows(vec![active]), rows(vec![current.clone()])],
        ] {
            let count = replies.len();
            let mongo = Mongo::new(replies).await;
            assert!(fixture(&mongo).begin(JobAdmission::Scheduled, "", "", start).await.unwrap().is_none());
            assert_eq!(mongo.commands().len(), count);
        }
        let mongo = Mongo::new(vec![rows(vec![current]), failure()]).await;
        assert!(fixture(&mongo).begin(JobAdmission::Queued, "", "", start).await.is_err());
        let commands = mongo.commands();
        let query = commands[1].get_document("query").unwrap();
        assert_eq!(query.get_bool("enabled"), Ok(true));
        assert_eq!(query.get_str("runState.lastRunAtIso"), Ok("previous"));
    }

    #[tokio::test]
    async fn finish_retries_only_recognize_the_same_run_and_outcome() {
        let started = OffsetDateTime::now_utc();
        let stamp = iso(started);
        for (response, expected) in [
            (rows(vec![doc!{"runState":{"currentStatus":"completed","startedAtIso":&stamp}}]), Some(true)),
            (rows(vec![doc!{"runState":{"currentStatus":"completed","startedAtIso":"later"}}]), Some(false)),
            (rows(vec![doc!{"runState":{"currentStatus":"failed","startedAtIso":&stamp}}]), Some(false)),
            (rows(vec![doc!{}]), Some(false)), (rows(vec![]), Some(false)), (failure(), None),
        ] {
            let mongo = Mongo::new(vec![doc!{"ok":1,"value":null}, response]).await;
            let run = JobRun { job: fixture(&mongo), started, actor: "worker".into(), config: Rule::default() };
            assert_eq!(run.finish(-1, "", "").await.ok().map(|r| r.is_some()), expected);
            assert_eq!(run.job.registry.generation.load(Ordering::Acquire), 0);
            assert_eq!(mongo.commands().len(), 2);
        }
    }

    #[tokio::test]
    async fn skipped_run_releases_its_lease_but_keeps_claimed_counts() {
        let mongo = Mongo::new(vec![saved(doc!{"manualRunEnabled":true}), saved(doc!{})]).await;
        let (redis, events) = crate::redis_test::recording(vec!["+1-0\r\n",":0\r\n"]).await;
        let job = JobRule {
            registry: NotificationRuleRegistry::watch(mongo.db.clone(), &Changes::default(), redis, false, false),
            key: "admin-telemetry".into(), group: None,
        };
        let run = job.begin(JobAdmission::Manual, "", "scheduler", OffsetDateTime::now_utc()).await.unwrap().unwrap();
        assert_eq!(run.trigger(), "scheduled");
        assert!(run.finish(1, "skipped", "").await.unwrap().is_some());
        assert!(!mongo.commands()[1].get_document("update").unwrap().get_document("$set").unwrap()
            .contains_key("runState.pendingClaimedCount"));
        if crate::domain::administration::Stats::telemetry_settings().enabled {
            let sent = tokio::time::timeout(std::time::Duration::from_secs(2), events).await.unwrap().unwrap();
            assert!(sent[0].iter().any(|arg| arg.contains("jobs.run.skipped")));
        } else {
            events.abort();
        }
    }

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
