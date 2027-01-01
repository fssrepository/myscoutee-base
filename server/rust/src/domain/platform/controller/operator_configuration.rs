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

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::fixtures::*;
    use crate::{
        domain::accounts::{AuthenticatedActor, Principal},
        mongo_test::{Mongo, cursor},
    };
    use serde_json::json;

    async fn operator(mongo: &Mongo, demo: bool) -> (Operator, Extension<Arc<Configuration>>) {
        let db = databases(mongo);
        let login = Arc::new(AccountLogin::start(&db).await.unwrap());
        let actor = Operator(Authenticated {
            db: db.real.clone(),
            principal: Principal {
                workspace: None,
                actor: AuthenticatedActor {
                    user_id: "operator".into(), email: String::new(), authorities: vec![],
                    identity: None, account_credential: false,
                },
                user: None, session_id: "session".into(), provider: "mock".into(),
                admin: false, operator: true, verified: true,
            },
            optional: false, demo, redis: db.redis.clone(),
        });
        let config = Configuration {
            login, providers: None, exchange: None, locks: Default::default(),
        };
        (actor, Extension(Arc::new(config)))
    }

    fn replies(row: Document) -> Vec<Document> {
        vec![
            cursor("deploymentConfigurations", vec![]),
            cursor("appSettings", vec![]),
            cursor("deploymentConfigurations", vec![row]),
        ]
    }

    #[tokio::test]
    async fn operator_save_checks_version_before_settings() {
        if !with_test_key() {
            return;
        }
        for (status, reply) in [
            (StatusCode::CONFLICT, doc! {"ok": 1, "n": 0, "nModified": 0}),
            (INVALID, doc! {"ok": 0, "code": 2, "errmsg": "write failed"}),
            (StatusCode::OK, doc! {"ok": 1, "n": 1, "nModified": 1}),
        ] {
            let row = verified_deployment();
            let mut script = replies(row.clone());
            script.push(reply);
            if status == StatusCode::OK {
                script.push(cursor("deploymentConfigurations", vec![row.clone()]));
                script.push(doc! {"ok": 1, "value": {"adminEmails": ["admin@example.org"]}});
            }
            let mongo = Mongo::new(script).await;
            let (actor, config) = operator(&mongo, false).await;
            let request = serde_json::from_value(json!({
                "adminEmails": ["Admin@example.org", "admin@example.org"], "socialLinks": [],
                "branding": {"productName": "New project", "logoUrl": "assets/logo/heart.webp"},
                "privacyContact": {"dataControllerName": "Example", "privacyContactEmail": "Privacy@example.org"},
                "integration": {"publicBaseUrl": "https://example.org/api/integrations/v1/"}
            })).unwrap();
            let result = update(actor, config, Ok(Json(request))).await;
            if status == StatusCode::OK {
                let Json(view) = result.unwrap();
                assert_eq!(view["capability"], "AVAILABLE");
                assert_eq!(view["adminEmails"], json!(["admin@example.org"]));
                assert_eq!(view["branding"]["productName"], "New project");
                assert_eq!(view["privacyContact"]["privacyContactEmail"], "privacy@example.org");
                assert_eq!(view["integration"]["publicBaseUrl"], "https://example.org/api/integrations/v1");
                assert!(view.get("payment").is_none());
                assert!(!view.to_string().contains("ciphertext"));
            } else {
                assert_eq!(result.unwrap_err(), status);
            }
            let commands = mongo.commands();
            assert_eq!(commands.len(), if status == StatusCode::OK { 6 } else { 4 });
            let write = commands[3].get_array("updates").unwrap()[0].as_document().unwrap();
            assert_eq!(write.get_document("q").unwrap(), &doc! {"_id": "deployment-configuration", "version": 1});
            let change = write.get_document("u").unwrap();
            assert_eq!(change.get_document("$inc").unwrap(), &doc! {"version": 1_i64});
            let set = change.get_document("$set").unwrap();
            assert_eq!(set.get_document("firebase").unwrap(), row.get_document("firebase").unwrap());
            assert_eq!(set.get_document("branding").unwrap().get_i64("revision").unwrap(), 1);
            if status == StatusCode::OK {
                assert_eq!(commands[4].get_str("find").unwrap(), "deploymentConfigurations");
                let settings = &commands[5];
                assert_eq!(settings.get_document("query").unwrap(), &doc! {"settingsKey": "global"});
                let changed = settings.get_document("update").unwrap().get_document("$set").unwrap();
                assert!(changed.get_bool("adminAccessEnabled").unwrap());
                assert_eq!(changed.get("adminEmails").unwrap(), &mongodb::bson::bson!(["admin@example.org"]));
            }
        }
    }

    #[tokio::test]
    async fn activation_rejects_demo_before_read_and_requires_current_tests() {
        if !with_test_key() {
            return;
        }
        for demo in [true, false] {
            let mut script = replies(deployment());
            if demo {
                script.pop();
            }
            let mongo = Mongo::new(script).await;
            let (actor, config) = operator(&mongo, demo).await;
            assert_eq!(activate(actor, config).await.unwrap_err(), StatusCode::CONFLICT);
            assert_eq!(mongo.commands().len(), if demo { 2 } else { 3 });
        }
    }
}
