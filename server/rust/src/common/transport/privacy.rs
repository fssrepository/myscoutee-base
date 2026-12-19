use super::{Binding, JobScope, Principal, Receipt, Remote, UserCommand, endpoint};
use crate::common::bootstrap::{Databases, Error};
use axum::{
    Extension, Json, Router, extract::DefaultBodyLimit, http::StatusCode, response::IntoResponse,
    routing::post,
};
use mongodb::Database;
use serde_json::json;

// Each action is bound to an explicit path and its own capability.
pub struct PrivacyAction {
    pub binding: Binding,
    pub path: &'static str,
    pub operation: &'static str,
}
impl PrivacyAction {
    pub fn routes<F, T>(&self, db: &Databases, cleanup: F) -> Result<Router, Error>
    where
        F: Fn(Database, bool, String) -> T + Clone + Send + Sync + 'static,
        T: Future<Output = Result<(), Error>> + Send + 'static,
    {
        let db = db.clone();
        let handler = move |Extension(p): Extension<Principal>,
                            input: Result<
            Json<UserCommand>,
            axum::extract::rejection::JsonRejection,
        >| {
            let db = p.mode.database(&db).clone();
            let cleanup = cleanup.clone();
            async move {
                let Some(Json(q)) = input.ok().filter(|v| v.valid()) else {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"code":"INVALID_REQUEST"})),
                    )
                        .into_response();
                };
                endpoint(
                    cleanup(db, p.mode == super::Mode::Demo, q.user_id)
                        .await
                        .map(|_| Receipt { completed: true }),
                    "PURGE_OUTCOME_UNKNOWN",
                )
            }
        };
        self.binding.protect(
            Router::new()
                .route(self.path, post(handler))
                .layer(DefaultBodyLimit::max(2 << 20)),
        )
    }
    pub async fn run(
        &self,
        client: Remote<'_>,
        group: Option<&str>,
        user: &str,
    ) -> Result<(), Error> {
        let q = UserCommand {
            scope: JobScope {
                active: true,
                group_id: group.map(str::to_owned),
            },
            user_id: user.into(),
        };
        if !q.valid() {
            return Err("invalid purge command".into());
        }
        let result: Receipt = client
            .post(
                self.path,
                &format!("{}.{}", self.binding.name, self.operation),
                2 << 20,
                8 << 20,
                &q,
            )
            .await?;
        if !result.completed {
            return Err("purge outcome unknown".into());
        }
        Ok(())
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct PurgeIds {
    pub scope: JobScope,
    pub ids: Vec<String>,
}
pub fn valid_ids(ids: &[String]) -> bool {
    ids.len() <= 4096
        && ids
            .iter()
            .all(|id| !id.trim().is_empty() && super::bounded(id, 512))
}
impl PurgeIds {
    pub fn valid(&self) -> bool {
        self.scope.valid() && valid_ids(&self.ids)
    }
}

pub fn purge_route<Q, R, F, T>(
    db: &Databases,
    binding: Binding,
    path: &'static str,
    valid: fn(&Q) -> bool,
    cleanup: F,
) -> Result<Router, Error>
where
    Q: serde::de::DeserializeOwned + Send + 'static,
    R: serde::Serialize + Send + 'static,
    F: Fn(Database, bool, Q) -> T + Clone + Send + Sync + 'static,
    T: Future<Output = Result<R, Error>> + Send + 'static,
{
    let db = db.clone();
    let handler =
        move |Extension(p): Extension<Principal>,
              input: Result<Json<Q>, axum::extract::rejection::JsonRejection>| {
            let db = p.mode.database(&db).clone();
            let cleanup = cleanup.clone();
            async move {
                let Some(Json(q)) = input.ok().filter(|v| valid(&v.0)) else {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"code":"INVALID_REQUEST"})),
                    )
                        .into_response();
                };
                endpoint(
                    cleanup(db, p.mode == super::Mode::Demo, q).await,
                    "PURGE_OUTCOME_UNKNOWN",
                )
            }
        };
    binding.protect(
        Router::new()
            .route(path, post(handler))
            .layer(DefaultBodyLimit::max(2 << 20)),
    )
}

impl Remote<'_> {
    pub async fn purge(&self, path: &str, query: &impl serde::Serialize) -> Result<(), Error> {
        let ack: Receipt = self.post(path, path, 2 << 20, 8 << 20, query).await?;
        if !ack.completed {
            return Err("purge outcome unknown".into());
        }
        Ok(())
    }
}
