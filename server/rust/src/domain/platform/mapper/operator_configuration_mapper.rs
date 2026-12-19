use crate::domain::platform::service::deployment_firebase_runtime::{
    firebase_client, present, public_firebase_client, text,
};
use mongodb::bson::Document;
use serde_json::{Value, json};

fn optional<'a>(row: &'a Document, key: &str) -> Option<&'a str> {
    let value = text(row, key);
    (!value.is_empty()).then_some(value)
}

pub fn firebase_configuration(f: &Document) -> Value {
    json!({"projectId":text(f,"projectId"),
 "authenticationCredentialConfigured":present(f,"authenticationCredentialEnvelope"),
 "messagingCredentialConfigured":present(f,"messagingCredentialEnvelope"),
 "publicConfiguration":public_firebase_client(f),
 "active":f.get_bool("active").unwrap_or(false),"readyToActivate":firebase_client(f).is_some(),
 "authenticationTestedAt":optional(f,"authenticationTestedAt"),"messagingTestedAt":optional(f,"messagingTestedAt"),"activatedAt":optional(f,"activatedAt")})
}

// Map individual public fields. The persisted configuration also contains secrets.
pub fn operator_configuration(
    row: &Document,
    public: &Value,
    providers: Option<Vec<Value>>,
    admins: Vec<String>,
    reason: Option<String>,
) -> Option<Value> {
    let mut branding = json!({});
    for key in [
        "productName",
        "logoCharacterIndex",
        "homeLabel",
        "logoUrl",
        "revision",
        "socialLinks",
    ] {
        branding[key] = public[key].clone();
    }
    let mut result = json!({"capability":if reason.is_some(){"BACKEND_UNAVAILABLE"}else{"AVAILABLE"},
 "unavailableReason":reason,"adminEmails":admins,"privacyContact":public["privacyContact"],"socialLinks":public["socialLinks"],
 "branding":branding,"integration":{"publicBaseUrl":optional(row.get_document("integration").ok()?,"publicBaseUrl")},
 "firebase":firebase_configuration(row.get_document("firebase").ok()?),"updatedAt":optional(row,"updatedAt")});
    if let Some(providers) = providers {
        let p = row.get_document("payment").ok()?;
        let configured = present(p, "credentialEnvelope");
        result["payment"] = json!({"availableProviders":providers,"providerId":optional(p,"providerId"),
   "publicBaseUrl":optional(p,"publicBaseUrl"),"merchantAccount":optional(p,"merchantAccount"),
   "credentialConfigured":configured,"credentialMask":if configured{optional(p,"credentialMask")}else{None},
   "exchangeRateUrl":p.get_str("exchangeRateUrl").ok()});
    }
    Some(result)
}
