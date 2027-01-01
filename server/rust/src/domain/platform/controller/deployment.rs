use crate::common::bootstrap::{Databases, is_demo};
use crate::domain::platform::firebase;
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
use url::Url;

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
            if value.encode_utf16().count() > limit
                || value.chars().any(char::is_control)
                || (value.is_empty() && !matches!(key, "icon" | "handle"))
            {
                return None;
            }
            item[key] = json!((!value.is_empty()).then_some(value));
        }
        let name = text(link, "provider").to_ascii_lowercase();
        let href = text(link, "url");
        let u = Url::parse(href).ok()?;
        if !name
            .bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphanumeric() || (i > 0 && b"._-".contains(&b)))
            || !providers.insert(name.clone())
            || !urls.insert(href)
            || u.scheme() != "https"
            || !u.has_host()
            || !u.username().is_empty()
            || u.password().is_some()
            || href.contains(' ')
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
        || owner.encode_utf16().count() > 160
        || mail.len() > 254
        || mail != mail.to_lowercase()
        || owner.chars().chain(mail.chars()).any(char::is_control)
    {
        return None;
    }
    if !mail.is_empty() {
        let (user, host) = mail.split_once('@')?;
        let (domain, suffix) = host.split_once('.')?;
        if user.is_empty()
            || domain.is_empty()
            || suffix.is_empty()
            || host.contains('@')
            || mail.chars().any(char::is_whitespace)
        {
            return None;
        }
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

    #[tokio::test]
    async fn deployment_firebase_never_caches_failures_or_demo() {
        use crate::mongo_test::{Mongo, cursor};
        let row = doc! {
            "schemaVersion": "1.6.2", "version": 1, "integration": {},
            "branding": {"productName": "Sample", "homeLabel": "Home", "revision": 0, "logoUrl": ""},
            "firebase": {"projectId": ""}, "socialLinks": [], "privacyContact": {}
        };
        let mongo = Mongo::new(vec![
            cursor("deploymentConfigurations", vec![row]),
            cursor("deploymentConfigurations", vec![]),
            doc! {"ok": 0, "code": 2, "errmsg": "find failed"},
        ]).await;
        let db = Databases {
            real: mongo.db.clone(), demo: mongo.db.clone(), shared: true,
            changes: Default::default(), demo_changes: Default::default(),
            redis: crate::common::redis::Client::new("127.0.0.1:0").unwrap(),
        };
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
        let mut row = doc! {
            "schemaVersion": "1.6.2", "version": 1, "integration": {},
            "branding": {"productName": "Sample", "homeLabel": "Home", "revision": 0, "logoUrl": ""},
            "firebase": {"projectId": ""}, "socialLinks": [], "privacyContact": {}
        };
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
}
