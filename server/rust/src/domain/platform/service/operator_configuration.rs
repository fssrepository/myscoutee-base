use super::{
    DeploymentSecrets, Firebase,
    deployment_firebase_runtime::{integer, present, text},
    operator_firebase_capability::WebConfiguration,
};
use crate::{common::bootstrap::Error, domain::platform::EncryptedSecret};
use mongodb::bson::{self, Bson, Document};
use serde::Deserialize;
use serde_json::{Value, json};

fn envelope(row: &Document, key: &str) -> Result<EncryptedSecret, Error> {
    Ok(bson::from_document(row.get_document(key)?.clone())?)
}

pub fn configuration_gap(row: &Document, payments: bool) -> Option<String> {
    if !DeploymentSecrets.key_available() {
        return Some("Operator configuration master key is unavailable.".into());
    }
    let verified = (|| -> Result<(), Error> {
        if payments {
            let p = row.get_document("payment")?;
            if present(p, "credentialEnvelope") {
                DeploymentSecrets.verify(
                    &format!(
                        "payment-credential/{}",
                        text(p, "providerId").to_lowercase()
                    ),
                    &envelope(p, "credentialEnvelope")?,
                )?;
            }
        }
        let f = row.get_document("firebase")?;
        for kind in ["authentication", "messaging"] {
            let key = format!("{kind}CredentialEnvelope");
            if present(f, &key) {
                DeploymentSecrets
                    .verify(&format!("firebase-{kind}-credential"), &envelope(f, &key)?)?;
            }
        }
        Ok(())
    })();
    verified
        .is_err()
        .then(|| "Unable to verify the configured deployment secret.".into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationTest {
    kind: String,
    destination_token: Option<String>,
    browser_readiness_token: Option<String>,
    browser_configuration_revision: Option<i64>,
    browser_app_id: Option<String>,
}
impl ConfigurationTest {
    pub fn valid(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "FIREBASE_AUTHENTICATION" | "FIREBASE_MESSAGING"
        ) && self
            .destination_token
            .as_ref()
            .is_none_or(|s| s.encode_utf16().count() <= 4096)
            && self
                .browser_readiness_token
                .as_ref()
                .is_none_or(|s| s.encode_utf16().count() <= 4096)
            && self
                .browser_app_id
                .as_ref()
                .is_none_or(|s| s.encode_utf16().count() <= 256)
    }
    async fn run(&self, f: &Document, kind: &str, title: &str) -> (bool, &'static str) {
        let token = self
            .browser_readiness_token
            .as_deref()
            .unwrap_or_default()
            .trim();
        let app = self.browser_app_id.as_deref().unwrap_or_default().trim();
        if kind == "messaging"
            && (token.is_empty()
                || self.browser_configuration_revision != Some(integer(f, "revision").unwrap_or(0))
                || app.is_empty()
                || f.get_document("publicClient")
                    .and_then(|d| d.get_str("appId"))
                    .ok()
                    != Some(app))
        {
            return (
                false,
                "Firebase messaging test failed. Browser readiness proof for the current saved configuration is required.",
            );
        }
        let result: Result<(), Error> = async {
            let raw = DeploymentSecrets.open(
                &format!("firebase-{kind}-credential"),
                &envelope(f, &format!("{kind}CredentialEnvelope"))?,
            )?;
            let client = Firebase::new(text(f, "projectId"), &raw)?;
            let web = f.get_document("publicClient")?;
            let config = WebConfiguration {
                api_key: text(web, "apiKey").into(),
                auth_domain: text(web, "authDomain").into(),
                storage_bucket: text(web, "storageBucket").into(),
                messaging_sender_id: text(web, "messagingSenderId").into(),
                app_id: text(web, "appId").into(),
                measurement_id: text(web, "measurementId").into(),
                vapid_key: text(web, "vapidKey").into(),
            };
            if kind == "messaging" {
                client
                    .send_test_message(
                        &config,
                        token,
                        self.destination_token.as_deref().unwrap_or_default().trim(),
                        title,
                    )
                    .await
            } else {
                client.test_authentication(&config).await
            }
        }
        .await;
        let ok = result.is_ok();
        (
            ok,
            match (kind, ok) {
                ("messaging", true) => "Firebase browser messaging readiness test succeeded.",
                ("messaging", false) => {
                    "Firebase messaging test failed. Check the configured web app, VAPID public key, project, browser support, and service-account permissions."
                }
                (_, true) => "Firebase authentication and browser configuration tests succeeded.",
                (_, false) => {
                    "Firebase authentication test failed. Check the configured web app, browser API key, project, and service-account permissions."
                }
            },
        )
    }
    pub async fn check(
        &self,
        f: &mut Document,
        title: &str,
        now: &str,
        demo: bool,
    ) -> (Value, bool) {
        let mut result = json!({"kind":self.kind,"success":false,"message":"Live Firebase capability tests are unavailable in Explore/demo mode.","testedAt":now,"firebase":null});
        if demo {
            return (result, false);
        }
        let kind = if self.kind == "FIREBASE_MESSAGING" {
            "messaging"
        } else {
            "authentication"
        };
        if text(f, "projectId").is_empty() || !present(f, &format!("{kind}CredentialEnvelope")) {
            result["message"] = json!(format!(
                "Firebase {kind} test unavailable: projectId and {kind} credential must be configured."
            ));
            return (result, false);
        }
        let (ok, message) = self.run(f, kind, title).await;
        result["message"] = json!(message);
        result["success"] = json!(ok);
        let revision = integer(f, "revision").unwrap_or(0);
        f.insert(format!("{kind}TestedRevision"), ok.then_some(revision));
        f.insert(format!("{kind}TestedAt"), ok.then_some(now));
        if !ok {
            f.insert("active", false);
            f.insert("activatedAt", Bson::Null);
        }
        (result, true)
    }
}
