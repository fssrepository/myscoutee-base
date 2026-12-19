use super::DeploymentSecrets;
use crate::{
    common::{
        bootstrap::Error,
        changes::{Changes, Subscription},
    },
    domain::platform::{EncryptedSecret, Firebase, Runtime},
};
use mongodb::{
    Database,
    bson::{self, Bson, Document, doc},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;
pub(crate) fn text<'a>(row: &'a Document, key: &str) -> &'a str {
    row.get_str(key).unwrap_or_default().trim()
}
pub(crate) fn integer(row: &Document, key: &str) -> Option<i64> {
    match row.get(key)? {
        Bson::Int32(n) => Some(i64::from(*n)),
        Bson::Int64(n) => Some(*n),
        _ => None,
    }
}
pub(crate) fn present(row: &Document, key: &str) -> bool {
    !matches!(row.get(key), None | Some(Bson::Null))
}
pub(crate) fn public_firebase_client(f: &Document) -> Value {
    let empty = Document::new();
    let public = f.get_document("publicClient").unwrap_or(&empty);
    let revision = integer(f, "revision").unwrap_or(0);
    let mut result = json!({"revision":revision,"projectId":text(f,"projectId")});
    for key in [
        "apiKey",
        "authDomain",
        "storageBucket",
        "messagingSenderId",
        "appId",
        "measurementId",
        "vapidKey",
    ] {
        let value = text(public, key);
        result[key] = json!(value);
    }
    result
}
pub(crate) fn firebase_client(f: &Document) -> Option<Value> {
    let revision = integer(f, "revision").unwrap_or(0);
    for kind in ["authentication", "messaging"] {
        if !present(f, &format!("{kind}CredentialEnvelope"))
            || integer(f, &format!("{kind}TestedRevision")) != Some(revision)
        {
            return None;
        }
    }
    if text(f, "projectId").is_empty() {
        return None;
    }
    let result = public_firebase_client(f);
    for key in [
        "apiKey",
        "authDomain",
        "messagingSenderId",
        "appId",
        "vapidKey",
    ] {
        if result[key] == "" {
            return None;
        }
    }
    Some(result)
}
struct CachedClient {
    revision: i64,
    envelope: EncryptedSecret,
    client: Arc<Firebase>,
}

pub struct DeploymentFirebaseRuntime {
    db: Database,
    config: Arc<Runtime>,
    startup: Option<Arc<Firebase>>,
    authentication: Mutex<Option<CachedClient>>,
    messaging: Mutex<Option<CachedClient>>,
}
impl DeploymentFirebaseRuntime {
    pub async fn start(
        db: &Database,
        changes: &Changes,
        config: Arc<Runtime>,
    ) -> Result<Arc<Self>, Error> {
        let rt = Arc::new(Self {
            db: db.clone(),
            startup: config.startup_client().await?.map(Arc::new),
            config,
            authentication: Mutex::new(None),
            messaging: Mutex::new(None),
        });
        let _ = rt.refresh().await;
        let runtime = rt.clone();
        let mut sub = Subscription::cache(
            "firebase-runtime",
            vec!["deploymentConfigurations"],
            move || {
                let runtime = runtime.clone();
                async move { runtime.refresh().await }
            },
        );
        sub.fields = vec!["firebase"];
        changes.watch(sub);
        Ok(rt)
    }
    async fn configuration(&self) -> mongodb::error::Result<Document> {
        let row = self
            .db
            .collection::<Document>("deploymentConfigurations")
            .find_one(doc! {"_id":"deployment-configuration"})
            .projection(doc! {"firebase":1})
            .await?;
        Ok(row
            .and_then(|mut row| row.remove("firebase"))
            .and_then(|v| v.as_document().cloned())
            .unwrap_or_default())
    }
    pub(crate) async fn refresh(&self) -> mongodb::error::Result<()> {
        let state = self.configuration().await;
        self.config
            .set_deployment_firebase(state.as_ref().is_ok_and(|f| {
                f.get_bool("active").ok() == Some(true) && firebase_client(f).is_some()
            }));
        *self.authentication.lock().await = None;
        *self.messaging.lock().await = None;
        state.map(drop)
    }
    // An incomplete active revision may never fall back to another Firebase project.
    async fn resolve(&self, demo: bool, kind: &str) -> Result<Arc<Firebase>, Error> {
        if demo {
            return Err("live Firebase disabled in demo mode".into());
        }
        let f = self.configuration().await?;
        if !f.get_bool("active").unwrap_or(false) {
            return self
                .startup
                .clone()
                .ok_or_else(|| "Firebase is inactive".into());
        }
        firebase_client(&f).ok_or("incomplete Firebase revision")?;
        let project = text(&f, "projectId");
        let revision = integer(&f, "revision").unwrap_or_default();
        let envelope: EncryptedSecret =
            bson::from_document(f.get_document(format!("{kind}CredentialEnvelope"))?.clone())?;
        let mut cached = if kind == "authentication" {
            self.authentication.lock().await
        } else {
            self.messaging.lock().await
        };
        if let Some(old) = cached.as_ref()
            && old.revision == revision
            && old.client.project == project
            && old.envelope == envelope
        {
            return Ok(old.client.clone());
        }
        let raw = DeploymentSecrets.open(&format!("firebase-{kind}-credential"), &envelope)?;
        let client = Arc::new(Firebase::new(project, &raw)?);
        *cached = Some(CachedClient {
            revision,
            envelope,
            client: client.clone(),
        });
        Ok(client)
    }
    pub async fn authentication_project(&self, demo: bool) -> Result<String, Error> {
        Ok(self.resolve(demo, "authentication").await?.project.clone())
    }
    pub async fn messaging(&self, demo: bool) -> Result<Arc<Firebase>, Error> {
        self.resolve(demo, "messaging").await
    }
}
