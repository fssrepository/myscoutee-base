use crate::common::bootstrap::{Databases, is_demo};
use crate::domain::platform::firebase;
use crate::domain::platform::service::operator_configuration_update::{EMAIL, social_url};
use axum::{
    Json, Router,
    extract::{OriginalUri, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::future::BoxFuture;
use mongodb::bson::{Document, doc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

pub type DemoProvider = fn() -> BoxFuture<'static, Result<Option<String>, StatusCode>>;
const UNAVAILABLE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;

use crate::domain::platform::service::deployment_firebase_runtime::{
    firebase_client, integer, present, text,
};
fn links(row: &Document) -> Option<Vec<Value>> {
    let mut providers = HashSet::new();
    let mut urls = HashSet::new();
    let mut result = Vec::new();
    for link in row.get_array("socialLinks").ok()? {
        let link = link.as_document()?;
        let mut item = json!({});
        for (key, limit) in [
            ("provider", 32),
            ("label", 80),
            ("url", 2048),
            ("icon", 64),
            ("handle", 80),
        ] {
            let value = text(link, key);
            if value.chars().count() > limit
                || value.chars().any(char::is_control)
                || (value.is_empty() && !matches!(key, "icon" | "handle"))
            {
                return None;
            }
            item[key] = json!((!value.is_empty()).then_some(value));
        }
        let name = text(link, "provider").to_ascii_lowercase();
        let href = text(link, "url");
        social_url(href)?;
        if !name
            .bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphanumeric() || (i > 0 && b"._-".contains(&b)))
            || !providers.insert(name.clone())
            || !urls.insert(href)
        {
            return None;
        }
        item["provider"] = json!(name);
        result.push(item);
    }
    Some(result)
}
pub(super) fn public(row: &Document, payments: bool) -> Option<Value> {
    let schema = semver::Version::parse(row.get_str("schemaVersion").ok()?).ok()?;
    if schema.major != 1
        || schema.minor < 6
        || !schema.pre.is_empty()
        || !schema.build.is_empty()
        || !present(row, "version")
        || !present(row, "integration")
    {
        return None;
    }
    let brand = row.get_document("branding").ok()?;
    let name = text(brand, "productName");
    let home = text(brand, "homeLabel");
    let index = integer(brand, "logoCharacterIndex").unwrap_or(0);
    let revision = integer(brand, "revision")?;
    if name.is_empty()
        || home.is_empty()
        || index < -1
        || index >= name.chars().count() as i64
        || revision < 0
        || !present(brand, "logoUrl")
    {
        return None;
    }
    let f = row.get_document("firebase").ok()?;
    if !present(f, "projectId") || integer(f, "revision").unwrap_or(0) < 0 {
        return None;
    }
    if f.get_bool("active").unwrap_or(false) {
        firebase_client(f)?;
    }
    let contact = row.get_document("privacyContact").ok()?;
    let owner = contact.get_str("dataControllerName").unwrap_or_default();
    let mail = contact.get_str("privacyContactEmail").unwrap_or_default();
    if owner != owner.trim()
        || mail != mail.trim()
        || owner.is_empty() != mail.is_empty()
        || owner.chars().count() > 160
        || mail.len() > 254
        || mail != mail.to_lowercase()
        || owner.chars().chain(mail.chars()).any(char::is_control)
    {
        return None;
    }
    if !mail.is_empty() && !EMAIL.is_match(mail) {
        return None;
    }
    let mut result = json!({"productName":name,"homeLabel":home,"logoCharacterIndex":index,"revision":revision,
        "logoUrl":text(brand,"logoUrl"),"firebaseMessagingConfigured":present(f,"messagingCredentialEnvelope"),
        "socialLinks":links(row)?,"privacyContact":{"configured":!owner.is_empty(),"dataControllerName":owner,"privacyContactEmail":mail}});
    if let Ok(enabled) = row.get_bool("interfaceModeSwitchEnabled") {
        result["interfaceModeSwitchEnabled"] = json!(enabled);
    }
    if payments {
        let p = row.get_document("payment").ok()?;
        let id = text(p, "providerId");
        if present(p, "credentialEnvelope")
            && (id.is_empty()
                || text(p, "publicBaseUrl").is_empty()
                || text(p, "credentialMask").is_empty()
                || (id.eq_ignore_ascii_case("barion") && text(p, "merchantAccount").is_empty()))
        {
            return None;
        }
        result["paymentProviderId"] = json!((!id.is_empty()).then_some(id));
    }
    Some(result)
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Session {
    session_kind: String,
}

async fn configuration(
    State((db, provider)): State<(Databases, Option<DemoProvider>)>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Query(query): Query<Session>,
) -> Response {
    let client = uri.path().ends_with("/firebase-config");
    let response = read_configuration(db, provider, headers, query, client).await.into_response();
    if client {
        let no_cache = [("cache-control", "no-store"), ("pragma", "no-cache")];
        return (no_cache, response).into_response();
    }
    response
}

async fn read_configuration(
    db: Databases,
    provider: Option<DemoProvider>,
    headers: HeaderMap,
    query: Session,
    client: bool,
) -> Result<Response, StatusCode> {
    let demo = is_demo(&headers, &query.session_kind);
    if demo && client {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let row = db
        .select(&headers, &query.session_kind)
        .collection::<Document>("deploymentConfigurations")
        .find_one(doc! {"_id":"deployment-configuration"})
        .await
        .map_err(|_| UNAVAILABLE)?
        .ok_or(UNAVAILABLE)?;
    let mut result = public(&row, provider.is_some()).ok_or(UNAVAILABLE)?;
    if client {
        let f = row.get_document("firebase").map_err(|_| UNAVAILABLE)?;
        if !f.get_bool("active").unwrap_or_default() {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        firebase::verified(f).ok_or(UNAVAILABLE)?;
        return Ok(Json(firebase_client(f).ok_or(UNAVAILABLE)?).into_response());
    }
    if let Some(load) = provider.filter(|_| demo) {
        result["paymentProviderId"] = json!(load().await?);
    }
    Ok(public_response(result, &headers))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Landing {
    default_workspace_type: String,
    available_workspace_types: Vec<String>,
}

fn public_response(mut result: Value, headers: &HeaderMap) -> Response {
    if let Some(raw) = headers.get("x-myscoutee-landing")
        && let Ok(entry) = serde_json::from_slice::<Landing>(raw.as_bytes())
        && entry.available_workspace_types.contains(&entry.default_workspace_type)
    {
        result["defaultWorkspaceType"] = json!(entry.default_workspace_type);
        result["availableWorkspaceTypes"] = json!(entry.available_workspace_types);
    }
    let headers = [("cache-control", "no-store"), ("vary", "User-Agent")];
    (headers, Json(result)).into_response()
}

pub fn routes(db: &Databases, provider: Option<DemoProvider>) -> Router {
    Router::new()
        .route("/deployment/configuration", get(configuration))
        .route(
            "/deployment/configuration/firebase-config",
            get(configuration),
        )
        .with_state((db.clone(), provider))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    fn deployment() -> Document {
        doc! {
            "schemaVersion": "1.6.2", "version": 1, "integration": {},
            "branding": {"productName": "Sample", "homeLabel": "Home", "revision": 0, "logoUrl": ""},
            "firebase": {"projectId": ""}, "socialLinks": [], "privacyContact": {}
        }
    }

    use crate::mongo_test::{Mongo, cursor};

    fn databases(mongo: &Mongo) -> Databases {
        Databases {
            real: mongo.db.clone(), demo: mongo.db.clone(), shared: true,
            changes: Default::default(), demo_changes: Default::default(),
            redis: crate::common::redis::Client::new("127.0.0.1:0").unwrap(),
        }
    }

    #[tokio::test]
    async fn deployment_uses_demo_provider_only_for_demo() {
        let mut row = deployment();
        row.insert("payment", doc! {"providerId": "real"});
        let mongo = Mongo::new(vec![cursor("deploymentConfigurations", vec![row]); 4]).await;
        let db = databases(&mongo);
        let demo: DemoProvider = || Box::pin(async { Ok(Some("sandbox".into())) });
        let failed: DemoProvider = || Box::pin(async { Err(UNAVAILABLE) });
        assert!(routes(&db, Some(demo)).has_routes());
        for (session, provider, expected) in [
            ("", Some(failed), Some("real")),
            ("demo", Some(demo), Some("sandbox")),
            ("demo", None, None),
            ("demo", Some(failed), None),
        ] {
            let response = configuration(
                State((db.clone(), provider)),
                OriginalUri("/deployment/configuration".parse().unwrap()),
                HeaderMap::new(),
                Query(Session { session_kind: session.into() }),
            ).await;
            if expected.is_none() && provider.is_some() {
                assert_eq!(response.status(), UNAVAILABLE);
                continue;
            }
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()["vary"], "User-Agent");
            let body = to_bytes(response.into_body(), 4096).await.unwrap();
            let data: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(data.get("paymentProviderId").map(Value::as_str), expected.map(Some));
        }
        assert_eq!(mongo.commands().len(), 4);
    }

    #[tokio::test]
    async fn deployment_firebase_never_caches_failures_or_demo() {
        let row = deployment();
        let mongo = Mongo::new(vec![
            cursor("deploymentConfigurations", vec![row]),
            cursor("deploymentConfigurations", vec![]),
            doc! {"ok": 0, "code": 2, "errmsg": "find failed"},
        ]).await;
        let db = databases(&mongo);
        for (session, status) in [
            ("demo", StatusCode::NO_CONTENT), ("", StatusCode::NO_CONTENT),
            ("", UNAVAILABLE), ("", UNAVAILABLE),
        ] {
            let response = configuration(
                State((db.clone(), None)),
                OriginalUri("/deployment/configuration/firebase-config".parse().unwrap()),
                HeaderMap::new(),
                Query(Session { session_kind: session.to_owned() }),
            ).await;
            assert_eq!(response.status(), status);
            assert_eq!(response.headers()["cache-control"], "no-store");
            assert_eq!(response.headers()["pragma"], "no-cache");
            assert!(to_bytes(response.into_body(), 1024).await.unwrap().is_empty());
        }
        let commands = mongo.commands();
        assert_eq!(commands.len(), 3);
        for command in commands {
            assert_eq!(command.get_str("find").unwrap(), "deploymentConfigurations");
            assert_eq!(command.get_document("filter").unwrap(), &doc! {"_id": "deployment-configuration"});
        }
    }

    #[tokio::test]
    async fn deployment_landing_entry() {
        let mut row = deployment();
        let mut expected = public(&row, false).unwrap();
        assert!(expected.get("interfaceModeSwitchEnabled").is_none());
        row.insert("interfaceModeSwitchEnabled", false);
        expected["interfaceModeSwitchEnabled"] = json!(false);
        for raw in [
            None, Some("{"),
            Some(r#"{"defaultWorkspaceType":"work","availableWorkspaceTypes":["dating"]}"#),
            Some(r#"{"defaultWorkspaceType":"work","availableWorkspaceTypes":["work",1]}"#),
            Some(r#"{"defaultWorkspaceType":"work","availableWorkspaceTypes":["work","dating"],"apps":{"private":{}}}"#),
        ] {
            let mut headers = HeaderMap::new();
            if let Some(value) = raw {
                headers.insert("x-myscoutee-landing", value.parse().unwrap());
            }
            let response = public_response(public(&row, false).unwrap(), &headers);
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()["cache-control"], "no-store");
            assert_eq!(response.headers()["vary"], "User-Agent");
            let body = to_bytes(response.into_body(), 4096).await.unwrap();
            let mut want = expected.clone();
            if raw.is_some_and(|s| s.contains("private")) {
                want["defaultWorkspaceType"] = json!("work");
                want["availableWorkspaceTypes"] = json!(["work","dating"]);
            }
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), want);
        }
    }

    fn active_deployment() -> Document {
        let mut row = deployment();
        row.insert("firebase", doc! {
            "active": true, "projectId": "test", "revision": 1,
            "authenticationTestedRevision": 1, "messagingTestedRevision": 1,
            "authenticationCredentialEnvelope": {}, "messagingCredentialEnvelope": {},
            "publicClient": {
                "apiKey": "test", "authDomain": "test.invalid", "messagingSenderId": "test",
                "appId": "test", "vapidKey": "test"
            }
        });
        row
    }

    #[tokio::test]
    async fn deployment_firebase_requires_both_verified_credentials() {
        use crate::domain::platform::{SecretEncryption, service::DeploymentSecrets};
        use mongodb::bson::to_document;
        // A private child process keeps the fixture key out of concurrent tests.
        if std::env::var_os("MSC_TEST_FIREBASE_KEY").is_none() {
            let key = tempfile::NamedTempFile::new().unwrap();
            std::fs::write(key.path(), "a".repeat(64)).unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", std::thread::current().name().unwrap()])
                .env("MSC_TEST_FIREBASE_KEY", "1")
                .env("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key.path())
                .status().unwrap();
            assert!(status.success());
            return;
        }

        let mut row = active_deployment();
        for kind in ["authentication", "messaging"] {
            let purpose = format!("firebase-{kind}-credential");
            let envelope = DeploymentSecrets.encrypt(&purpose, "mock credential").unwrap();
            row.get_document_mut("firebase").unwrap()
                .insert(format!("{kind}CredentialEnvelope"), to_document(&envelope).unwrap());
        }
        let mut invalid = row.clone();
        let firebase = invalid.get_document_mut("firebase").unwrap();
        let auth = firebase.get_document("authenticationCredentialEnvelope").unwrap().clone();
        firebase.insert("messagingCredentialEnvelope", auth);
        let mongo = Mongo::new(vec![
            cursor("deploymentConfigurations", vec![invalid]),
            cursor("deploymentConfigurations", vec![row]),
        ]).await;
        let db = databases(&mongo);
        for status in [UNAVAILABLE, StatusCode::OK] {
            let response = configuration(
                State((db.clone(), None)),
                OriginalUri("/deployment/configuration/firebase-config".parse().unwrap()),
                HeaderMap::new(), Query(Session::default()),
            ).await;
            assert_eq!(response.status(), status);
            assert_eq!(response.headers()["cache-control"], "no-store");
            assert_eq!(response.headers()["pragma"], "no-cache");
            let body = to_bytes(response.into_body(), 4096).await.unwrap();
            if status == UNAVAILABLE {
                assert!(body.is_empty());
            } else {
                assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({
                    "apiKey": "test", "authDomain": "test.invalid", "messagingSenderId": "test",
                    "appId": "test", "vapidKey": "test", "revision": 1, "projectId": "test",
                    "storageBucket": "", "measurementId": ""
                }));
            }
        }
        assert_eq!(mongo.commands().len(), 2);
    }

    #[test]
    fn public_schema_and_firebase() {
        let mut row = active_deployment();
        for schema in ["1.6.0", "1.6.1", "1.6.2", "1.6.10", "1.10.0"] {
            row.insert("schemaVersion", schema);
            assert_eq!(public(&row, false).unwrap()["firebaseMessagingConfigured"], true);
        }
        row.get_document_mut("firebase").unwrap().insert("authenticationTestedRevision", 0);
        assert!(public(&row, false).is_none());
        let mut row = deployment();
        for schema in ["", "1.5.2", "1.6", "1.6.01", "1.6.3-invalid", "1.6.3+build", "2.0.0"] {
            row.insert("schemaVersion", schema);
            assert!(public(&row, false).is_none(), "{schema}");
        }
        row.insert("schemaVersion", 5);
        assert!(public(&row, false).is_none());
    }

    #[test]
    fn public_requires_complete_fields() {
        use mongodb::bson::Bson;
        for key in ["schemaVersion", "version", "branding", "privacyContact", "integration", "socialLinks", "firebase"] {
            let mut row = deployment();
            row.insert(key, Bson::Null);
            assert!(public(&row, false).is_none(), "{key}");
        }
        for (group, field, value) in [
            ("branding", "productName", Bson::from("")),
            ("branding", "homeLabel", Bson::from(" ")),
            ("branding", "logoUrl", Bson::Null),
            ("branding", "revision", Bson::Null),
            ("branding", "revision", Bson::Int32(-1)),
            ("branding", "logoCharacterIndex", Bson::Int32(-2)),
            ("branding", "logoCharacterIndex", Bson::Int32(6)),
            ("firebase", "projectId", Bson::Null),
            ("firebase", "revision", Bson::Int64(-1)),
        ] {
            let mut row = deployment();
            row.get_document_mut(group).unwrap().insert(field, value);
            assert!(public(&row, false).is_none(), "{field}");
        }
        let email = "privacy@example.org";
        for (owner, mail, valid) in [
            ("Example", email, true), ("Example", "", false), ("", email, false),
            ("Example", "PRIVACY@example.org", false), ("Example", "invalid", false),
            ("Example ", email, false), ("Example", " privacy@example.org", false),
            ("A\nB", email, false), (&"x".repeat(161), email, false),
            (&"🌍".repeat(160), email, true), ("Example", &format!("{}@example.org", "é".repeat(122)), false),
        ] {
            let mut row = deployment();
            row.insert("privacyContact", doc! {"dataControllerName": owner, "privacyContactEmail": mail});
            assert_eq!(public(&row, false).is_some(), valid, "{owner} {mail}");
        }
    }

    #[test]
    fn public_social_links() {
        let first = doc! {"provider": "Site", "label": "Visit", "url": "https://site.test", "secret": "private"};
        let mut row = deployment();
        row.insert("socialLinks", vec![first.clone()]);
        assert_eq!(public(&row, false).unwrap()["socialLinks"], json!([{
            "provider": "site", "label": "Visit", "url": "https://site.test", "icon": null, "handle": null
        }]));
        for (key, value) in [
            ("provider", "site"), ("provider", "bad name"), ("url", "https://site.test"),
            ("url", "http://other.test"), ("provider", ".site"), ("url", "https://@other.test"),
            ("url", "https://:password@other.test"), ("url", "https://other.test\\page"),
            ("url", "https://other.test/a b"), ("url", "https://user@other.test"),
            ("url", "https:///a"), ("url", "%zz"), ("label", " "),
            ("icon", "embedded\nnewline"), ("handle", &"x".repeat(81)),
        ] {
            let mut other = doc! {"provider": "other", "label": "Another", "url": "https://other.test"};
            other.insert(key, value);
            row.insert("socialLinks", vec![first.clone(), other]);
            assert!(public(&row, false).is_none(), "{key} {value}");
        }
    }

    #[test]
    fn payment_is_required_only_with_provider() {
        let mut row = deployment();
        assert!(public(&row, true).is_none());
        let payment = doc! {
            "providerId": "barion", "publicBaseUrl": "https://shop.example",
            "credentialMask": "••••", "credentialEnvelope": {}, "merchantAccount": "a@b.example"
        };
        row.insert("payment", payment.clone());
        assert_eq!(public(&row, true).unwrap()["paymentProviderId"], "barion");
        let mut other = payment.clone();
        other.insert("providerId", "other");
        other.remove("merchantAccount");
        row.insert("payment", other);
        assert_eq!(public(&row, true).unwrap()["paymentProviderId"], "other");
        for key in ["providerId", "publicBaseUrl", "credentialMask", "merchantAccount"] {
            let mut incomplete = payment.clone();
            incomplete.remove(key);
            row.insert("payment", incomplete);
            assert!(public(&row, true).is_none(), "{key}");
            assert!(public(&row, false).unwrap().get("paymentProviderId").is_none());
        }
    }
}
