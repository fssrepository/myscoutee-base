use crate::{
    common::bootstrap::Error,
    domain::{
        accounts::{AccountLogin, auth::Operator},
        notifications::service::RoleEvent,
        platform::{
            OperatorAnnouncementDto, OperatorUpdateApprovalDto, OperatorUpdateEventPageDto,
            OperatorUpdateJobDto, OperatorUpdateOverviewDto, UpdateConfig,
            config::operator_update_properties::update_properties, parse_version,
            service::operator_update::UpdateJobs, service::operator_update_release::ReleasePage,
        },
    },
};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, rejection::JsonRejection},
    http::StatusCode,
    routing::{get, post},
};
use std::{sync::Arc, time::Duration};

struct Updates {
    jobs: UpdateJobs,
    product: &'static str,
    login: Arc<AccountLogin>,
}

pub fn routes(login: Arc<AccountLogin>, product: &'static str) -> Result<Router, Error> {
    let updates = Arc::new(Updates {
        login: login.clone(),
        jobs: UpdateJobs::new(update_properties(product)?),
        product,
    });
    if parse_version(&updates.jobs.config.software_version).is_ok() {
        tokio::spawn(updates.clone().check_notifications());
    }
    Ok(Router::new()
        .route("/operator/updates", get(overview).post(approve))
        .route("/operator/updates/jobs/{jobId}/rollback", post(rollback))
        .route("/operator/updates/jobs/{jobId}", get(status))
        .route("/operator/updates/jobs/{jobId}/events", get(events))
        .route("/operator/updates/releases", get(releases))
        .route("/operator/updates/releases/{version}", get(release))
        .layer(Extension(updates))
        .with_state(login))
}

async fn releases(
    Operator(a): Operator,
    Extension(updates): Extension<Arc<Updates>>,
) -> Result<Json<ReleasePage>, StatusCode> {
    let page = updates.jobs.config.releases(None).await?;
    updates
        .notify(&page, a.demo)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(page))
}
async fn release(
    _: Operator,
    Extension(updates): Extension<Arc<Updates>>,
    Path(version): Path<String>,
) -> Result<Json<OperatorAnnouncementDto>, StatusCode> {
    updates
        .jobs
        .config
        .releases(Some(&version))
        .await?
        .items
        .into_iter()
        .next()
        .map(Json)
        .ok_or(StatusCode::CONFLICT)
}

impl Updates {
    async fn notify(&self, page: &ReleasePage, demo: bool) -> Result<(), Error> {
        let Ok(current) = parse_version(&self.jobs.config.software_version) else {
            return Ok(());
        };
        for item in &page.items {
            let Some(m) = item.update_manifest.as_ref() else {
                continue;
            };
            let version = &m.release_version;
            if parse_version(version)? <= current {
                continue;
            }
            let (title, prefix) = if self.product == "myscoutee" {
                ("New MyScoutee version", "MyScoutee")
            } else {
                ("New version", "Version")
            };
            self.login
                .roles(demo)
                .publish(RoleEvent {
                    kind: "release-available",
                    id: version,
                    operators: true,
                    title,
                    body: &format!("{prefix} {version} is available. Review it before installing."),
                    parameters: [("releaseVersion".into(), version.clone())].into(),
                    operator_target: "updates",
                    ..Default::default()
                })
                .await?;
        }
        Ok(())
    }
    async fn check_notifications(self: Arc<Self>) {
        tokio::time::sleep(Duration::from_secs(120)).await;
        loop {
            if tokio::fs::symlink_metadata(&self.jobs.config.release_public_key_path)
                .await
                .is_ok_and(|f| f.is_file())
            {
                let failed = match self.jobs.config.releases(None).await {
                    Ok(page) => {
                        let real = self.notify(&page, false).await;
                        let demo = if self.login.databases.shared {
                            Ok(())
                        } else {
                            self.notify(&page, true).await
                        };
                        real.is_err() || demo.is_err()
                    }
                    Err(_) => true,
                };
                if failed {
                    eprintln!("scheduled release notification check failed")
                }
            }
            tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
        }
    }
}

async fn read_state<T: Send + 'static>(
    updates: Arc<Updates>,
    f: impl FnOnce(&UpdateConfig) -> Result<T, StatusCode> + Send + 'static,
) -> Result<Json<T>, StatusCode> {
    tokio::task::spawn_blocking(move || f(&updates.jobs.config))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map(Json)
}

async fn overview(
    Operator(a): Operator,
    Extension(updates): Extension<Arc<Updates>>,
) -> Result<Json<OperatorUpdateOverviewDto>, StatusCode> {
    read_state(updates, move |c| c.overview(a.demo)).await
}

async fn status(
    Operator(a): Operator,
    Extension(updates): Extension<Arc<Updates>>,
    Path(id): Path<String>,
) -> Result<Json<OperatorUpdateJobDto>, StatusCode> {
    if a.demo {
        return Err(StatusCode::CONFLICT);
    }
    read_state(updates, move |c| c.update_status(&id)).await
}

#[derive(serde::Deserialize)]
struct EventQuery {
    after: Option<i64>,
    limit: Option<i32>,
}

async fn events(
    Operator(a): Operator,
    Extension(updates): Extension<Arc<Updates>>,
    Path(id): Path<String>,
    Query(q): Query<EventQuery>,
) -> Result<Json<OperatorUpdateEventPageDto>, StatusCode> {
    if a.demo {
        return Err(StatusCode::CONFLICT);
    }
    read_state(updates, move |c| {
        c.update_events(&id, q.after.unwrap_or(0), q.limit.unwrap_or(50))
    })
    .await
}

async fn approve(
    Operator(a): Operator,
    Extension(updates): Extension<Arc<Updates>>,
    body: Result<Json<OperatorUpdateApprovalDto>, JsonRejection>,
) -> Result<(StatusCode, Json<OperatorUpdateJobDto>), StatusCode> {
    let Json(approval) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    if a.demo || !updates.jobs.config.enabled {
        return Err(StatusCode::CONFLICT);
    }
    let job = updates
        .jobs
        .approve(
            &a.principal.actor.user_id,
            &approval.announcement_id,
            None,
            async |page| {
                updates
                    .notify(page, false)
                    .await
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
            },
        )
        .await?;
    Ok((StatusCode::ACCEPTED, Json(job)))
}

async fn rollback(
    Operator(a): Operator,
    Extension(updates): Extension<Arc<Updates>>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<OperatorUpdateJobDto>), StatusCode> {
    if a.demo {
        return Err(StatusCode::CONFLICT);
    }
    let job = updates
        .jobs
        .approve(&a.principal.actor.user_id, "", Some(&id), async |_| Ok(()))
        .await?;
    Ok((StatusCode::ACCEPTED, Json(job)))
}
