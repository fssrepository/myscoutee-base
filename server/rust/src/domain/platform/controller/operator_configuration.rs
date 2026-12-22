use super::deployment::public;
use crate::{
    common::iso,
    domain::{
        accounts::{
            AccountLogin,
            auth::{Authenticated, Operator},
        },
        platform::{
            mapper::operator_configuration_mapper::{
                firebase_configuration, operator_configuration,
            },
            service::{
                deployment_firebase_runtime::firebase_client,
                operator_configuration::{ConfigurationTest, configuration_gap},
                operator_configuration_update::{ConfigurationUpdate, Exchange},
            },
        },
    },
};
use axum::{
    Extension, Json, Router,
    extract::rejection::JsonRejection,
    http::StatusCode,
    routing::{get, post},
};
use futures_util::future::BoxFuture;
use mongodb::{
    Database,
    bson::{Document, doc},
};
use serde_json::Value;
use std::sync::Arc;
use time::OffsetDateTime;
use tokio::sync::Mutex;

type Providers = fn(Database) -> BoxFuture<'static, Result<Vec<Value>, String>>;
const INVALID: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;
const UNAVAILABLE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
struct Configuration {
    login: Arc<AccountLogin>,
    providers: Option<Providers>,
    exchange: Option<Exchange>,
    locks: [Mutex<()>; 2],
}

pub fn routes(
    login: Arc<AccountLogin>,
    providers: Option<Providers>,
    exchange: Option<Exchange>,
    labels: [crate::domain::localization::Cache; 2],
) -> Router {
    Router::new()
        .route("/operator/configuration", get(configuration).put(update))
        .route(
            "/operator/configuration/tests",
            post(test).layer(Extension(labels)),
        )
        .route("/operator/configuration/firebase/activate", post(activate))
        .layer(Extension(Arc::new(Configuration {
            login: login.clone(),
            providers,
            exchange,
            locks: Default::default(),
        })))
        .with_state(login)
}

async fn configuration(
    Operator(a): Operator,
    Extension(c): Extension<Arc<Configuration>>,
) -> Result<Json<Value>, StatusCode> {
    c.handle(a, false, None, None).await
}
async fn activate(
    Operator(a): Operator,
    Extension(c): Extension<Arc<Configuration>>,
) -> Result<Json<Value>, StatusCode> {
    if a.demo {
        return Err(StatusCode::CONFLICT);
    }
    c.handle(a, true, None, None).await
}
async fn test(
    Extension(labels): Extension<[crate::domain::localization::Cache; 2]>,
    h: axum::http::HeaderMap,
    Operator(a): Operator,
    Extension(c): Extension<Arc<Configuration>>,
    body: Result<Json<ConfigurationTest>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let Json(request) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    if !request.valid() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mode = usize::from(a.demo);
    let Json(mut result) = if a.demo {
        Json(
            request
                .check(
                    &mut Document::new(),
                    "",
                    &iso(OffsetDateTime::now_utc()),
                    true,
                )
                .await
                .0,
        )
    } else {
        c.handle(a, false, Some(request), None).await?
    };
    if let Some(key) = result["message"].as_str() {
        result["message"] = serde_json::json!(
            labels[mode]
                .messages(crate::common::bootstrap::header(&h, "accept-language"))
                .await
                .snapshot()
                .request_message(crate::common::bootstrap::header(&h, "accept-language"), key)
        );
    }
    Ok(Json(result))
}

async fn update(
    Operator(a): Operator,
    Extension(c): Extension<Arc<Configuration>>,
    body: Result<Json<ConfigurationUpdate>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let Json(request) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    c.handle(a, false, None, Some(request)).await
}

impl Configuration {
    async fn handle(
        &self,
        a: Authenticated,
        activate: bool,
        test: Option<ConfigurationTest>,
        update: Option<ConfigurationUpdate>,
    ) -> Result<Json<Value>, StatusCode> {
        let normalized = update
            .as_ref()
            .map(ConfigurationUpdate::normalize)
            .transpose()?;
        let _lock = self.locks[usize::from(a.demo)].lock().await;
        let mut row =
            a.db.collection::<Document>("deploymentConfigurations")
                .find_one(doc! {"_id":"deployment-configuration"})
                .await
                .map_err(|_| UNAVAILABLE)?
                .ok_or(UNAVAILABLE)?;
        let mut view = public(&row, self.providers.is_some()).ok_or(UNAVAILABLE)?;
        let now = iso(OffsetDateTime::now_utc());
        if let Some(request) = test {
            let f = row.get_document_mut("firebase").map_err(|_| UNAVAILABLE)?;
            let (mut result, save) = request
                .check(
                    f,
                    view["productName"].as_str().unwrap_or_default(),
                    &now,
                    false,
                )
                .await;
            result["firebase"] = firebase_configuration(f);
            if save {
                self.save(&a, &mut row, &now).await?
            }
            return Ok(Json(result));
        }
        let mut reason = configuration_gap(&row, self.providers.is_some());
        if (activate || update.is_some()) && reason.is_some() {
            return Err(UNAVAILABLE);
        }
        if activate {
            let f = row.get_document_mut("firebase").map_err(|_| UNAVAILABLE)?;
            firebase_client(f).ok_or(StatusCode::CONFLICT)?;
            f.insert("active", true);
            f.insert("activatedAt", now.as_str());
        }
        let providers = if let Some(provider) = self.providers {
            match provider(a.db.clone()).await {
                Ok(providers) => Some(providers),
                Err(_) if activate || update.is_some() => return Err(UNAVAILABLE),
                Err(message) => {
                    reason = Some(
                        format!(
                            "{} Payment provider catalog is unavailable: {}",
                            reason.unwrap_or_default(),
                            message
                        )
                        .trim()
                        .to_owned(),
                    );
                    Some(Vec::new())
                }
            }
        } else {
            None
        };
        let settings = self.login.roles(a.demo).settings;
        let admins = if let (Some(update), Some((admins, links))) = (update, normalized) {
            row.insert("socialLinks", links);
            update.apply(&mut row, providers.as_deref(), a.demo, self.exchange)?;
            view = public(&row, self.providers.is_some()).ok_or(StatusCode::BAD_REQUEST)?;
            self.save(&a, &mut row, &now).await?;
            settings
                .update_admin_emails(admins)
                .await
                .map_err(|_| INVALID)?
        } else {
            if activate {
                self.save(&a, &mut row, &now).await?
            }
            settings.admin_emails()
        };
        operator_configuration(&row, &view, providers, admins, reason)
            .map(Json)
            .ok_or(UNAVAILABLE)
    }

    async fn save(
        &self,
        a: &Authenticated,
        row: &mut Document,
        now: &str,
    ) -> Result<(), StatusCode> {
        row.insert("updatedAt", now);
        let mut changes = doc! {"updatedAt":now};
        for k in [
            "firebase",
            "branding",
            "privacyContact",
            "integration",
            "socialLinks",
            "payment",
        ] {
            if let Some(value) = row.get(k) {
                changes.insert(k, value.clone());
            }
        }
        let filter = doc! {"_id":"deployment-configuration","version":row.get("version").ok_or(INVALID)?.clone()};
        let result =
            a.db.collection::<Document>("deploymentConfigurations")
                .update_one(filter, doc! {"$set":changes,"$inc":{"version":1i64}})
                .await
                .map_err(|_| INVALID)?;
        if result.matched_count != 1 {
            return Err(StatusCode::CONFLICT);
        }
        if !a.demo {
            let _ = self.login.firebase.refresh().await;
        }
        Ok(())
    }
}
