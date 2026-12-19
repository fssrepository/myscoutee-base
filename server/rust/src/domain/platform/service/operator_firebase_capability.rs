use super::firebase_push_delivery::{FAILED, Firebase, field};
use crate::common::bootstrap::Error;
use base64::{
    Engine,
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
};
use serde_json::json;
use url::Url;
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebConfiguration {
    pub api_key: String,
    pub auth_domain: String,
    #[serde(default)]
    pub storage_bucket: String,
    pub messaging_sender_id: String,
    pub app_id: String,
    #[serde(default)]
    pub measurement_id: String,
    #[serde(default)]
    pub vapid_key: String,
}
impl Firebase {
    async fn verify_web(&self, c: &WebConfiguration) -> Result<(), Error> {
        if [
            c.api_key.trim(),
            c.auth_domain.trim(),
            c.messaging_sender_id.trim(),
            c.app_id.trim(),
        ]
        .contains(&"")
            || matches!(c.app_id.trim(), "." | "..")
        {
            return Err(FAILED.into());
        }
        let endpoint = self.endpoint(
            "https://firebase.googleapis.com/v1beta1/projects/",
            &["webApps", c.app_id.trim(), "config"],
        );
        let actual = self.call(endpoint, None, None).await?;
        for (name, expected) in [
            ("projectId", &self.project),
            ("appId", &c.app_id),
            ("apiKey", &c.api_key),
            ("messagingSenderId", &c.messaging_sender_id),
            ("projectNumber", &c.messaging_sender_id),
            ("measurementId", &c.measurement_id),
            ("storageBucket", &c.storage_bucket),
        ] {
            let got = field(&actual, name);
            if !expected.trim().is_empty()
                && got != expected.trim()
                && !(name == "storageBucket" && got.is_empty())
            {
                return Err(FAILED.into());
            }
        }
        Ok(())
    }
    pub async fn test_authentication(&self, c: &WebConfiguration) -> Result<(), Error> {
        self.verify_web(c).await?;
        let base = "https://identitytoolkit.googleapis.com/v2/projects/";
        let mut url = self.endpoint(base, &["config"]);
        url.query_pairs_mut().append_pair(
            "fields",
            "name,authorizedDomains,signIn(email(enabled,passwordRequired))",
        );
        let config = self.call(url, None, None).await?;
        let domain = c.auth_domain.trim().trim_end_matches('.');
        let authorized = config["authorizedDomains"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| s.as_str())
            .any(|s| s.trim().trim_end_matches('.').eq_ignore_ascii_case(domain));
        if domain.is_empty() || !authorized || config["signIn"]["email"]["enabled"] != true {
            return Err(FAILED.into());
        }
        let mut url = self.endpoint(base, &["defaultSupportedIdpConfigs", "google.com"]);
        url.query_pairs_mut()
            .append_pair("fields", "name,enabled,clientId");
        let provider = self.call(url, None, None).await?;
        if provider["enabled"] != true
            || field(&provider, "clientId").is_empty()
            || !field(&provider, "name").ends_with("/defaultSupportedIdpConfigs/google.com")
        {
            return Err(FAILED.into());
        }
        let origin = format!("https://{}", c.auth_domain.trim());
        let mut url =
            Url::parse("https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri")?;
        url.query_pairs_mut().append_pair("key", c.api_key.trim());
        let result = self
            .call(
                url,
                Some(json!({"providerId":"google.com","continueUri":format!("{origin}/entry")})),
                Some(&origin),
            )
            .await?;
        if field(&result, "providerId") != "google.com"
            || field(&result, "authUri").is_empty()
            || field(&result, "sessionId").is_empty()
        {
            return Err(FAILED.into());
        }
        let url = self.endpoint(
            "https://identitytoolkit.googleapis.com/v1/projects/",
            &["accounts:lookup"],
        );
        self.call(
            url,
            Some(json!({"localId":["myscoutee-operator-capability-test"]})),
            None,
        )
        .await?;
        Ok(())
    }
    pub async fn send_test_message(
        &self,
        c: &WebConfiguration,
        token: &str,
        extra: &str,
        title: &str,
    ) -> Result<(), Error> {
        let encoded = c.vapid_key.trim();
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .or_else(|_| URL_SAFE.decode(encoded))
            .map_err(|_| FAILED)?;
        if bytes.len() != 65
            || bytes[0] != 4
            || p256::PublicKey::from_sec1_bytes(&bytes).is_err()
            || token.trim().is_empty()
            || title.trim().is_empty()
        {
            return Err(FAILED.into());
        }
        self.verify_web(c).await?;
        for dest in crate::common::distinct_ids([token, extra]) {
            self.send_message(json!({"token":dest,"notification":{"title":title.trim(),"body":"Operator messaging configuration is working."},"data":{"operator_capability_test":"true"}})).await?;
        }
        Ok(())
    }
}
