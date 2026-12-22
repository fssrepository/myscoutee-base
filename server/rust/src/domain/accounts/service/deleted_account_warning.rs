use super::deleted_account_purge::{ProductPurge, PurgeScope};
use crate::{
    common::{bootstrap::Error, iso, parse_exact_instant},
    domain::{
        email::{Delivery, EmailSendRequest, EmailSendResult, Sending, Subscriptions, render_text},
        localization::Cache,
        notifications::service::notification_rule_registry::{
            JobAdmission, JobRule, JobRun, NotificationRuleRegistry,
        },
        platform::service::DeploymentSecrets,
    },
};
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
    error::{ErrorKind, WriteFailure},
    options::ReturnDocument,
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};

const RULE: &str = "account-deletion-warning";
const COLLECTION: &str = "accountDeletionWarnings";
const WARNING_DAYS: i32 = 5;
const MAX_ATTEMPTS: i32 = 4;

pub fn start(
    registries: &[Arc<NotificationRuleRegistry>],
    labels: [Cache; 2],
    product: impl ProductPurge,
) {
    let registries = registries.to_vec();
    let delay = std::env::var("EMAIL_ACCOUNT_WARNING_CHECK_DELAY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(60000);
    tokio::spawn(async move {
        loop {
            for registry in &registries {
                let Ok(groups) = registry.configured_groups(RULE).await else {
                    eprintln!("account warning schedule unavailable");
                    continue;
                };
                let delivery = Delivery {
                    db: registry.db.clone(),
                    demo: registry.demo,
                    labels: labels[registry.demo as usize].clone(),
                    subscriptions: Subscriptions(DeploymentSecrets),
                };
                for job in groups {
                    if tick(&product, &delivery, job, OffsetDateTime::now_utc())
                        .await
                        .is_err()
                    {
                        eprintln!("account deletion warning failed")
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await
        }
    });
}
fn due(group: Option<&str>, now: OffsetDateTime) -> Document {
    doc! {"baseGroupId":group,"status":"retry","nextAttemptAtIso":{"$lte":iso(now)},"attemptCount":{"$lt":MAX_ATTEMPTS}}
}
async fn tick(
    product: &impl ProductPurge,
    delivery: &Delivery,
    job: JobRule,
    now: OffsetDateTime,
) -> Result<(), Error> {
    let db = &job.registry.db;
    let mode = if job.due(now).await? {
        JobAdmission::Scheduled
    } else {
        if !delivery.enabled().await?
            || db
                .collection::<Document>(COLLECTION)
                .find_one(due(job.group.as_deref(), now))
                .await?
                .is_none()
        {
            return Ok(());
        }
        JobAdmission::Queued
    };
    let Some(run) = job
        .begin(mode, "account.deletion.warning.started", RULE, now)
        .await?
    else {
        return Ok(());
    };
    let mut sent = 0;
    let result: Result<&str, Error> = async {
        if !delivery.enabled().await? {
            return Ok("operator.email.notConfigured");
        }
        let scope = product.scope(db, job.group.as_deref()).await?;
        deliver(&run, &scope, delivery, &mut sent).await?;
        Ok("account.deletion.warning.completed")
    }
    .await;
    match result {
        Ok(detail) => {
            run.finish(sent, "completed", detail).await?;
        }
        Err(e) => {
            run.finish(sent, "failed", "account.deletion.warning.failed")
                .await?;
            return Err(e);
        }
    }
    Ok(())
}

async fn deliver(
    run: &JobRun,
    scope: &PurgeScope,
    delivery: &Delivery,
    sent: &mut i32,
) -> Result<(), Error> {
    let days = scope.days.clamp(1, 365);
    if days < WARNING_DAYS {
        return Ok(());
    }
    let db = &delivery.db;
    let now = run.started;
    let group = run.job.group.as_deref();
    let warnings = db.collection::<Document>(COLLECTION);
    warnings.update_many(doc!{"baseGroupId":group,"status":"sending","startedAtIso":{"$lt":iso(now-Duration::seconds(120))}},
 doc!{"$set":{"status":"unknown","error":"Delivery outcome is unknown; automatic resend suppressed."}}).await?;
    let catalog = delivery.labels.resolve("en").await?.snapshot();
    let subject = catalog
        .message("en", "account.deletion.warning.subject")
        .ok_or("missing warning subject")?;
    let body = catalog
        .message("en", "account.deletion.warning.body")
        .ok_or("missing warning body")?;
    let mut failed = false;
    let mut retries = warnings
        .find(due(group, now))
        .sort(doc! {"nextAttemptAtIso":1,"_id":1})
        .limit(100)
        .await?;
    while let Some(retry) = retries.try_next().await? {
        let mut filter = due(group, now);
        filter.insert("_id", retry.get_str("_id")?);
        filter.insert("attemptCount", retry.get_i32("attemptCount")?);
        let update = doc! {"$set":{"status":"sending","startedAtIso":iso(now)},"$inc":{"attemptCount":1},"$unset":{"nextAttemptAtIso":""}};
        let Some(claim) = warnings
            .find_one_and_update(filter, update)
            .return_document(ReturnDocument::After)
            .await?
        else {
            continue;
        };
        let outcome = deliver_claim(db, delivery, &claim, now, days, subject, body).await?;
        *sent += outcome.max(0);
        failed |= outcome < 0;
    }
    let filter = doc! {"profileStatus":"deleted","workspaceGroupId":scope.workspace_criteria(group),
    "deletedAtIso":{"$gt":iso(now-Duration::days(days.into())),"$lte":iso(now-Duration::days((days-WARNING_DAYS).into()))},
    "$expr":{"$ne":["$deletedAtIso",{"$ifNull":["$deletionWarningFor",""]}]}};
    let mut users = db
        .collection::<Document>("users")
        .find(filter)
        .projection(doc! {"userId":1,"deletedAtIso":1})
        .sort(doc! {"deletedAtIso":1,"userId":1})
        .limit(100)
        .await?;
    while let Some(u) = users.try_next().await? {
        let uid = u.get_str("userId")?;
        let episode = u.get_str("deletedAtIso")?;
        let id = format!("{uid}:{episode}");
        if let Some(existing) = warnings.find_one(doc! {"_id":&id}).await? {
            if existing.get_str("status").ok() != Some("sending") {
                mark_handled(db, uid, episode).await?;
            }
            continue;
        }
        let claim = doc! {"_id":id,"baseGroupId":group,"userId":uid,"deletedAtIso":episode,"status":"sending","startedAtIso":iso(now),"attemptCount":1};
        match warnings.insert_one(&claim).await {
            Ok(_) => {}
            Err(e) if matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000) =>
            {
                continue;
            }
            Err(e) => return Err(e.into()),
        }
        let outcome = deliver_claim(db, delivery, &claim, now, days, subject, body).await?;
        *sent += outcome.max(0);
        failed |= outcome < 0;
    }
    if failed {
        return Err("some deletion warnings were not accepted".into());
    }
    Ok(())
}

// The deletion timestamp identifies an episode. Only an explicit retry can acquire a second claim.
async fn deliver_claim(
    db: &Database,
    delivery: &impl Sending,
    claim: &Document,
    now: OffsetDateTime,
    days: i32,
    subject: &str,
    body: &str,
) -> Result<i32, Error> {
    let id = claim.get_str("_id")?;
    let uid = claim.get_str("userId")?;
    let episode = claim.get_str("deletedAtIso")?;
    let purge_at = parse_exact_instant(episode).ok_or("invalid deletion timestamp")?
        + Duration::days(days.into());
    let attempts = claim.get_i32("attemptCount")?;
    let mut provider = Bson::Null;
    let mut next = None;
    let current = if purge_at > now {
        db.collection::<Document>("users")
            .find_one(doc! {"userId":uid,"profileStatus":"deleted","deletedAtIso":episode})
            .await?
    } else {
        None
    };
    let (status, outcome) = if let Some(user) = current {
        let name = user.get_str("name").unwrap_or_default();
        let variables = [
            ("name".into(), Some(name.to_owned())),
            ("purgeAt".into(), Some(iso(purge_at))),
        ]
        .into();
        let q = EmailSendRequest {
            to_email: user.get_str("email").unwrap_or_default().into(),
            to_name: name.into(),
            subject: subject.into(),
            text_body: render_text(body, &variables),
            category: RULE.into(),
            metadata: [("deletionEpisode".into(), id.to_owned())].into(),
            ..Default::default()
        };
        let result = delivery.send(q).await.unwrap_or_else(|_| {
            EmailSendResult::unknown("Email delivery outcome is unknown.".into())
        });
        if result.accepted || !result.provider_message_id.is_empty() {
            provider = Bson::String(result.provider_message_id)
        }
        if result.suppressed {
            ("unsubscribed", 0)
        } else if result.accepted {
            ("sent", 1)
        } else if result.outcome_unknown {
            ("unknown", -1)
        } else if result.retryable && (1..MAX_ATTEMPTS).contains(&attempts) {
            let finished = OffsetDateTime::now_utc();
            let remaining = (purge_at - finished).whole_seconds().max(0);
            let base = std::env::var("EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS")
                .ok()
                .and_then(|v| v.parse::<i64>().ok())
                .unwrap_or(60)
                .max(1)
                .min(remaining);
            let delay = (base << (attempts - 1))
                .max(result.retry_after_seconds)
                .min(remaining);
            next = Some(iso(finished + Duration::seconds(delay)));
            ("retry", -1)
        } else {
            ("failed", -1)
        }
    } else {
        ("cancelled", 0)
    };
    let mut fields = doc! {"status":status,"providerMessageId":provider,"finishedAtIso":iso(OffsetDateTime::now_utc())};
    let mut update = Document::new();
    if let Some(value) = next {
        fields.insert("nextAttemptAtIso", value);
    } else {
        update.insert("$unset", doc! {"nextAttemptAtIso":""});
    }
    update.insert("$set", fields);
    db.collection::<Document>(COLLECTION)
        .update_one(
            doc! {"_id":id,"status":"sending","attemptCount":attempts},
            update,
        )
        .await?;
    mark_handled(db, uid, episode).await?;
    Ok(outcome)
}
async fn mark_handled(db: &Database, uid: &str, episode: &str) -> Result<(), Error> {
    db.collection::<Document>("users")
        .update_one(
            doc! {"userId":uid,"deletedAtIso":episode},
            doc! {"$set":{"deletionWarningFor":episode}},
        )
        .await?;
    Ok(())
}
