use crate::{
    common::{
        bootstrap::Error, delete_by_any_field, distinct_ids, iso, mongo_id, parse_exact_instant,
        signatures::sha256,
    },
    domain::{
        accounts::{AccountPurgeJob as Job, repository::queries},
        chat::service::chat_privacy::purge_user_chat_activity,
        help::service::anonymize_authors,
        integrations::service::participant_privacy::{ParticipantRecords, purge_participant_data},
        media::{S3Store, Storage},
        notifications::service::{
            adjust_pending_count,
            notification_privacy::{anonymize_rule_authors, purge_delivery_data},
            notification_rule_registry::{JobAdmission, JobRun, NotificationRuleRegistry},
        },
    },
};
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
    options::ReturnDocument,
};
use std::{collections::HashMap, sync::Arc};
use time::{Duration, OffsetDateTime};

const RULE: &str = "account-purge";
pub struct PurgeScope {
    pub days: i32,
    pub workspaces: HashMap<String, String>,
}

#[cfg(feature = "transport")]
use crate::{
    common::transport::Client,
    domain::{
        chat::transport::chat_privacy, help::transport::help_privacy,
        notifications::transport::notification_privacy,
    },
};
#[cfg(feature = "transport")]
#[derive(Clone)]
struct PurgeClients {
    chats: Arc<Client>,
    documents: Arc<Client>,
    notices: Arc<Client>,
}

pub struct PurgeContext {
    #[cfg(feature = "transport")]
    remote: Option<PurgeClients>,
    pub db: Database,
    pub store: Option<Arc<S3Store>>,
    pub demo: bool,
    pub job: Job,
    pub group: Option<String>,
}
pub trait ProductPurge: ParticipantRecords + 'static {
    fn scope(
        &self,
        db: &Database,
        group: Option<&str>,
    ) -> impl Future<Output = Result<PurgeScope, Error>> + Send;
    fn before_chat(&self, pc: &mut PurgeContext) -> impl Future<Output = Result<(), Error>> + Send;
    fn references(&self, pc: &mut PurgeContext) -> impl Future<Output = Result<(), Error>> + Send;
    fn unlink(&self, pc: &mut PurgeContext) -> impl Future<Output = Result<(), Error>> + Send;
}
pub struct AccountPurge;
impl ParticipantRecords for AccountPurge {}
impl ProductPurge for AccountPurge {
    async fn scope(&self, _: &Database, _: Option<&str>) -> Result<PurgeScope, Error> {
        let days = std::env::var("USERS_ACCOUNT_PURGE_WINDOW_DAYS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(30);
        Ok(PurgeScope {
            days,
            workspaces: HashMap::new(),
        })
    }
    async fn before_chat(&self, _: &mut PurgeContext) -> Result<(), Error> {
        Ok(())
    }
    async fn references(&self, pc: &mut PurgeContext) -> Result<(), Error> {
        let user = pc.job.user_id.as_str();
        delete_by_any_field(
            &pc.db,
            "userFriendships",
            user,
            &["leftUserId", "rightUserId"],
        )
        .await?;
        pc.purge_access(self).await?;
        pc.delete_session_actions().await?;
        pc.purge_notification_delivery().await?;
        pc.anonymize_help_authors().await?;
        pc.anonymize_notification_authors().await?;
        Ok(())
    }
    async fn unlink(&self, _: &mut PurgeContext) -> Result<(), Error> {
        Ok(())
    }
}

pub fn start(
    registries: &[Arc<NotificationRuleRegistry>],
    store: Option<Arc<S3Store>>,
    product: impl ProductPurge,
    owns_resources: bool,
) {
    schedule(
        registries,
        store,
        product,
        owns_resources,
        #[cfg(feature = "transport")]
        None,
    )
}
#[cfg(feature = "transport")]
pub fn start_remote(
    registries: &[Arc<NotificationRuleRegistry>],
    store: Option<Arc<S3Store>>,
    product: impl ProductPurge,
    owns_resources: bool,
) -> Result<(), Error> {
    let remote = PurgeClients {
        chats: chat_privacy::PRIVACY.client()?,
        documents: help_privacy::PRIVACY.client()?,
        notices: notification_privacy::PRIVACY.client()?,
    };
    schedule(registries, store, product, owns_resources, Some(remote));
    Ok(())
}
fn schedule(
    registries: &[Arc<NotificationRuleRegistry>],
    store: Option<Arc<S3Store>>,
    product: impl ProductPurge,
    owns_resources: bool,
    #[cfg(feature = "transport")] remote: Option<PurgeClients>,
) {
    let registries = registries.to_vec();
    let delay = std::env::var("USERS_DELETED_ACCOUNT_PURGE_DELAY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(3600000);
    tokio::spawn(async move {
        loop {
            for registry in &registries {
                match registry.configured_groups(RULE).await {
                    Err(e) => eprintln!("account purge schedule lookup failed: {e}"),
                    Ok(groups) => {
                        for job in groups {
                            let run = match job
                                .begin(
                                    JobAdmission::Scheduled,
                                    "Scheduled deleted-account purge started.",
                                    RULE,
                                    OffsetDateTime::now_utc(),
                                )
                                .await
                            {
                                Ok(Some(run)) => run,
                                Ok(None) => continue,
                                Err(e) => {
                                    eprintln!("account purge admission failed: {e}");
                                    continue;
                                }
                            };
                            let receipt = match process(
                                &run,
                                &store,
                                &product,
                                owns_resources,
                                #[cfg(feature = "transport")]
                                remote.as_ref(),
                            )
                            .await
                            {
                                Ok(n) => {
                                    run.finish(
                                        n,
                                        "completed",
                                        "Processed scheduled deleted-account purge work.",
                                    )
                                    .await
                                }
                                Err(e) => run.finish(0, "failed", &e.to_string()).await,
                            };
                            if let Err(e) = receipt {
                                eprintln!("account purge receipt failed: {e}")
                            }
                        }
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await
        }
    });
}
async fn process(
    run: &JobRun,
    store: &Option<Arc<S3Store>>,
    product: &impl ProductPurge,
    owns_resources: bool,
    #[cfg(feature = "transport")] remote: Option<&PurgeClients>,
) -> Result<i32, Error> {
    let registry = &run.job.registry;
    let db = &registry.db;
    let group = run.job.group.as_deref();
    let now = run.started;
    let scope = product.scope(db, group).await?;
    let cutoff = iso(now - Duration::days(scope.days.clamp(1, 365).into()));
    let matches = |user: &Document| {
        scope
            .workspaces
            .get(user.get_str("workspaceGroupId").unwrap_or_default())
            .map(String::as_str)
            == group
    };
    let context = |job: Job| PurgeContext {
        #[cfg(feature = "transport")]
        remote: remote.cloned(),
        db: db.clone(),
        store: store.clone(),
        demo: registry.demo,
        job,
        group: run.job.group.clone(),
    };
    let users = db.collection::<Document>("users");
    let mut count = 0;
    for status in ["deleted", "onboarding"] {
        let expired = users
            .find(doc! {"profileStatus":status,"deletedAtIso":{"$lte":&cutoff,"$ne":""}})
            .await?
            .try_collect::<Vec<_>>()
            .await?;
        for user in expired {
            let id = user.get_str("userId").unwrap_or_default().trim();
            if id.is_empty() || !matches(&user) {
                continue;
            }
            let job = load_job(db, id, group, now).await?;
            if context(job)
                .purge(&user, product, owns_resources, now)
                .await?
            {
                count += 1
            }
        }
    }
    let states = ["pending".into(), "running".into(), "failed".into()];
    for job in queries::purges_by_status(db, &states).await? {
        if job.user_id.is_empty()
            || job.base_group_id != group.unwrap_or_default()
            || !due(&job, now)
        {
            continue;
        }
        let user = users.find_one(doc! {"userId":&job.user_id}).await?;
        let mut pc = context(job);
        let Some(user) = user else {
            pc.complete(now).await?;
            continue;
        };
        let deleted = user.get_str("deletedAtIso").unwrap_or_default();
        if !matches!(user.get_str("profileStatus"), Ok("deleted" | "onboarding"))
            || deleted.is_empty()
            || deleted > cutoff.as_str()
            || !matches(&user)
        {
            continue;
        }
        if pc.purge(&user, product, owns_resources, now).await? {
            count += 1
        }
    }
    Ok(count)
}

async fn load_job(
    db: &Database,
    user: &str,
    group: Option<&str>,
    now: OffsetDateTime,
) -> Result<Job, Error> {
    if let Some(job) = queries::purge_for_user(db, user).await? {
        return Ok(job);
    }
    let queued = doc! {"userId":user,"baseGroupId":group,"userHash":sha256(format!("account-purge:{user}").as_bytes()).trim_start_matches("sha256:"),
    "status":"pending","stage":"queued","retryCount":0,"createdDate":iso(now),"updatedDate":iso(now)};
    db.collection::<Job>(Job::COLLECTION)
        .find_one_and_update(doc! {"userId":user}, doc! {"$setOnInsert":queued})
        .upsert(true)
        .return_document(ReturnDocument::After)
        .await?
        .ok_or_else(|| "account purge job creation failed".into())
}
fn due(job: &Job, now: OffsetDateTime) -> bool {
    let deadline = match job.status.as_str() {
        "completed" => return false,
        "running" => &job.locked_until_iso,
        "failed" => &job.next_retry_at_iso,
        _ => return true,
    };
    parse_exact_instant(deadline).is_none_or(|t| t <= now)
}

impl PurgeContext {
    pub async fn purge_notification_delivery(&self) -> Result<(), Error> {
        #[cfg(feature = "transport")]
        if let Some(remote) = &self.remote {
            return notification_privacy::PURGE_DELIVERY_DATA
                .run(
                    remote.notices.for_mode(self.demo),
                    self.group.as_deref(),
                    &self.job.user_id,
                )
                .await;
        }
        purge_delivery_data(&self.db, &self.job.user_id).await?;
        Ok(())
    }
    pub async fn anonymize_notification_authors(&self) -> Result<(), Error> {
        #[cfg(feature = "transport")]
        if let Some(remote) = &self.remote {
            return notification_privacy::ANONYMIZE_RULE_AUTHORS
                .run(
                    remote.notices.for_mode(self.demo),
                    self.group.as_deref(),
                    &self.job.user_id,
                )
                .await;
        }
        anonymize_rule_authors(&self.db, &self.job.user_id).await?;
        Ok(())
    }
    pub async fn anonymize_help_authors(&self) -> Result<(), Error> {
        #[cfg(feature = "transport")]
        if let Some(remote) = &self.remote {
            return help_privacy::ANONYMIZE_AUTHORS
                .run(
                    remote.documents.for_mode(self.demo),
                    self.group.as_deref(),
                    &self.job.user_id,
                )
                .await;
        }
        anonymize_authors(&self.db, &self.job.user_id).await?;
        Ok(())
    }
    pub async fn purge_chat(&self) -> Result<(), Error> {
        #[cfg(feature = "transport")]
        if let Some(remote) = &self.remote {
            return chat_privacy::PURGE_USER_CHAT_ACTIVITY
                .run(
                    remote.chats.for_mode(self.demo),
                    self.group.as_deref(),
                    &self.job.user_id,
                )
                .await;
        }
        purge_user_chat_activity(&self.db, self.storage().as_ref(), &self.job.user_id).await?;
        Ok(())
    }
    async fn update(&mut self, fields: Document, remove: &[&str]) -> Result<(), Error> {
        let mut filter = doc! {"_id":mongo_id::value(&self.job.id),"userId":&self.job.user_id,"status":&self.job.status};
        if self.job.locked_until_iso.is_empty() {
            filter.insert("lockedUntilIso", doc! {"$in":[null,""]});
        } else {
            filter.insert("lockedUntilIso", &self.job.locked_until_iso);
        }
        let mut update = doc! {"$set":fields};
        if !remove.is_empty() {
            let unset = remove
                .iter()
                .map(|s| (s.to_string(), Bson::String(String::new())))
                .collect::<Document>();
            update.insert("$unset", unset);
        }
        self.job = self
            .db
            .collection::<Job>(Job::COLLECTION)
            .find_one_and_update(filter, update)
            .return_document(ReturnDocument::After)
            .await?
            .ok_or("account purge ownership changed")?;
        Ok(())
    }
    pub async fn mark(&mut self, stage: &str) -> Result<(), Error> {
        let now = OffsetDateTime::now_utc();
        self.update(doc!{"status":"running","stage":stage,"updatedDate":iso(now),"lockedUntilIso":iso(now+Duration::minutes(30))},&[]).await
    }
    pub async fn remember_owned(
        &mut self,
        events: &[String],
        assets: &[String],
    ) -> Result<(), Error> {
        let events = distinct_ids(
            self.job
                .owned_event_ids
                .iter()
                .chain(events)
                .map(String::as_str),
        );
        let assets = distinct_ids(
            self.job
                .owned_asset_ids
                .iter()
                .chain(assets)
                .map(String::as_str),
        );
        self.update(doc! {"ownedEventIds":events,"ownedAssetIds":assets}, &[])
            .await
    }
    async fn complete(&mut self, now: OffsetDateTime) -> Result<(), Error> {
        self.update(doc!{"status":"completed","stage":"completed","ownedEventIds":[],"ownedAssetIds":[],"completedAtIso":iso(now),"updatedDate":iso(now)},
 &["userId","nextRetryAtIso","lockedUntilIso","lastError"]).await
    }
    async fn fail(&mut self, error: &str) -> Result<(), Error> {
        let now = OffsetDateTime::now_utc();
        let retry = self
            .job
            .retry_count
            .unwrap_or_default()
            .max(0)
            .saturating_add(1);
        let delay = Duration::minutes((15_i64 << (retry - 1).min(7)).min(1440));
        self.update(doc!{"status":"failed","retryCount":retry,"nextRetryAtIso":iso(now+delay),"lastError":error.trim().chars().take(500).collect::<String>(),"updatedDate":iso(now)},&["lockedUntilIso"]).await
    }
    async fn purge(
        &mut self,
        user: &Document,
        product: &impl ProductPurge,
        owns_resources: bool,
        now: OffsetDateTime,
    ) -> Result<bool, Error> {
        if !due(&self.job, now) {
            return Ok(false);
        }
        let started = if self.job.started_at_iso.is_empty() {
            iso(now)
        } else {
            self.job.started_at_iso.clone()
        };
        self.update(doc!{"status":"running","baseGroupId":self.group.as_deref(),"stage":"start","startedAtIso":started,
 "lockedUntilIso":iso(now+Duration::minutes(30)),"updatedDate":iso(now)},&["nextRetryAtIso","lastError"]).await?;
        if let Err(e) = self.cleanup(user, product, owns_resources).await {
            self.fail(&e.to_string()).await?;
            return Ok(false);
        }
        self.complete(OffsetDateTime::now_utc()).await?;
        Ok(true)
    }

    pub fn storage(&self) -> Option<Storage<'_, S3Store>> {
        self.store.as_deref().map(|store| Storage {
            store,
            demo: self.demo,
            operator: false,
        })
    }
    async fn cleanup(
        &mut self,
        user: &Document,
        product: &impl ProductPurge,
        owns_resources: bool,
    ) -> Result<(), Error> {
        if !owns_resources
            && (!self.job.owned_event_ids.is_empty() || !self.job.owned_asset_ids.is_empty())
        {
            return Err("recorded product cleanup requires its installed owner".into());
        }
        self.mark("profile-media").await?;
        if let Some(storage) = self.storage()
            && let Ok(images) = user.get_array("images")
        {
            for reference in images.iter().filter_map(Bson::as_str) {
                storage.delete(reference).await?
            }
        }
        product.before_chat(self).await?;
        self.mark("chat-activity").await?;
        self.purge_chat().await?;
        self.mark("referenced-documents").await?;
        product.references(self).await?;
        if owns_resources {
            self.mark("global-identity-unlink").await?;
            product.unlink(self).await?;
        }
        self.mark("delete-user").await?;
        let filter = doc! {"_id":user.get("_id").ok_or("missing user id")?,"userId":&self.job.user_id,
        "deletedAtIso":user.get_str("deletedAtIso")?,"profileStatus":user.get_str("profileStatus")?};
        if self
            .db
            .collection::<Document>("users")
            .delete_one(filter)
            .await?
            .deleted_count
            == 0
        {
            return Err("account deletion request changed".into());
        }
        if user.get_bool("accountPurgePendingCounterTracked") == Ok(true) {
            adjust_pending_count(
                &self.db,
                self.group.as_deref(),
                RULE,
                -1,
                "admin.jobs.table.affected",
            )
            .await?;
        }
        Ok(())
    }
    pub async fn purge_access(&self, product: &impl ParticipantRecords) -> Result<(), Error> {
        purge_participant_data(&self.db, &self.job.user_id, product).await?;
        for name in ["privacyConsents", "accountDeletionWarnings"] {
            delete_by_any_field(&self.db, name, &self.job.user_id, &["userId"]).await?
        }
        Ok(())
    }
    pub async fn delete_session_actions(&self) -> Result<(), Error> {
        delete_by_any_field(
            &self.db,
            "userSessionActions",
            &self.job.user_id,
            &["userId", "createdUser", "updatedUser"],
        )
        .await?;
        Ok(())
    }
}
