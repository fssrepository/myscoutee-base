use super::{DELETION_JOB, DeletionQueue, MediaDeletionProcessor, S3Store};
use crate::{
    common::{bootstrap::Error, iso},
    domain::{
        media::config::ensure_deletion_indexes,
        notifications::service::notification_rule_registry::{
            JobAdmission, JobRule, JobRun, NotificationRuleRegistry,
        },
    },
};
use mongodb::bson::DateTime;
use std::{sync::Arc, time::Duration};
use time::OffsetDateTime;

#[derive(Clone)]
pub struct MediaDeletionWorker {
    pub processor: MediaDeletionProcessor,
    pub registry: Arc<NotificationRuleRegistry>,
    pub group: Option<String>,
}
pub async fn start_deletion_workers(
    registries: &[Arc<NotificationRuleRegistry>],
    store: Option<Arc<S3Store>>,
    separate_retry_queue: bool,
) -> Result<Vec<MediaDeletionWorker>, Error> {
    let mut workers = vec![];
    for registry in registries {
        ensure_deletion_indexes(&registry.db, separate_retry_queue).await?;
        let processor = MediaDeletionProcessor {
            db: registry.db.clone(),
            store: store.clone(),
            separate_retry_queue,
        };
        workers.push(MediaDeletionWorker {
            processor,
            registry: registry.clone(),
            group: None,
        });
    }
    let delay = std::env::var("MEDIA_DELETION_CHECK_DELAY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(10000);
    let scheduled = workers.clone();
    tokio::spawn(async move {
        loop {
            for worker in &scheduled {
                if let Err(e) = worker.tick().await {
                    eprintln!("media deletion tick failed: {e}")
                }
            }
            tokio::time::sleep(Duration::from_millis(delay)).await
        }
    });
    Ok(workers)
}
impl MediaDeletionWorker {
    async fn tick(&self) -> Result<(), Error> {
        let mut error = None;
        for job in self.registry.configured_groups(DELETION_JOB).await? {
            match job
                .begin(
                    JobAdmission::Scheduled,
                    "media.deletion.started",
                    "scheduler",
                    OffsetDateTime::now_utc(),
                )
                .await
            {
                Ok(Some(run)) => {
                    if let Err(err) = self.process_run(&run).await {
                        error = Some(err)
                    }
                }
                Ok(None) => {}
                Err(err) => error = Some(err.into()),
            }
        }
        error.map_or(Ok(()), Err)
    }
    async fn process_run(&self, run: &JobRun) -> Result<(), Error> {
        let result = self
            .processor
            .process(
                run.job.group.as_deref(),
                DateTime::now(),
                None,
                Some(&iso(run.started)),
            )
            .await;
        let (count, status, detail) = match result {
            Err(_) => (0, "failed", "media.deletion.failed"),
            Ok(result) if result.failed > 0 => {
                (result.deleted, "failed", "media.deletion.storage.failed")
            }
            Ok(result) => (result.deleted, "completed", "media.deletion.completed"),
        };
        run.finish(count, status, detail).await?;
        Ok(())
    }
}
impl DeletionQueue for MediaDeletionWorker {
    async fn enqueue(
        &self,
        base_group_id: Option<&str>,
        references: &[String],
    ) -> Result<(), Error> {
        self.processor.enqueue(base_group_id, references).await
    }
    async fn run(&self, actor: &str, started: OffsetDateTime) -> Result<(), Error> {
        let job = JobRule {
            registry: self.registry.clone(),
            key: DELETION_JOB.into(),
            group: self.group.clone(),
        };
        let Some(config) = job.find().await? else {
            return Ok(());
        };
        if !config
            .run_state
            .as_ref()
            .is_some_and(|s| s.started_at_iso == iso(started) && s.current_status == "running")
        {
            return Ok(());
        }
        self.process_run(&JobRun {
            job,
            started,
            actor: actor.into(),
            config,
        })
        .await
    }
}
