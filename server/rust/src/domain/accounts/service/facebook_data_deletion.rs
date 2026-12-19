use super::super::dto::FacebookDataDeletionResponse;
use base64::{
    Engine,
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
};
use ring::{digest, hmac};
use serde_json::Value;
use std::env::var;

pub fn status_page(code: &str) -> String {
    let code = code.trim();
    let body = if code.is_empty() {
        r##"<p>No confirmation code was provided. If you requested deletion through Meta/Facebook, use the status URL returned with the confirmation response.</p>"##.to_owned()
    } else {
        let escaped = code
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#39;");
        [r##"<p>Confirmation code: <strong>"##,&escaped,r##"</strong></p><p>The deletion request has been received. If it matches an existing MyScoutee account, that account is scheduled for deletion through the same account deletion flow used in the app.</p>"##].concat()
    };
    [r##"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MyScoutee data deletion status</title><style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f6f7fb;color:#10233f;}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border:1px solid #d8e0ee;border-radius:12px;box-shadow:0 16px 40px rgba(16,35,63,.08);}h1{margin:0 0 12px;font-size:28px;line-height:1.15;}p{font-size:16px;line-height:1.6;color:#41516d;}strong{color:#10233f;}</style></head><body><main><h1>MyScoutee data deletion status</h1>"##,&body,r##"<p>Deleted accounts can be reactivated within 30 days. After that window, eligible account data is permanently purged or anonymized according to the privacy policy.</p></main></body></html>"##].concat()
}

pub fn deletion_id(signed: &str, secret: &str) -> Option<String> {
    if secret.trim().is_empty() {
        return None;
    }
    let (signature, payload) = signed.trim().split_once('.')?;
    let decode = |s: &str| {
        URL_SAFE_NO_PAD
            .decode(s)
            .or_else(|_| URL_SAFE.decode(s))
            .ok()
    };
    let signature = decode(signature)?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hmac::verify(&key, payload.as_bytes(), &signature).ok()?;
    let data: Value = serde_json::from_slice(&decode(payload)?).ok()?;
    if let Some(algorithm) = data.get("algorithm") {
        let alg = algorithm.as_str()?.trim();
        if !alg.is_empty() && !alg.eq_ignore_ascii_case("HMAC-SHA256") {
            return None;
        }
    }
    let id = match &data["user_id"] {
        Value::String(s) => s.trim().to_owned(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    (!id.is_empty()).then_some(id)
}
pub fn confirmation(id: &str) -> FacebookDataDeletionResponse {
    let digest = digest::digest(&digest::SHA256, id.trim().as_bytes());
    let code = format!("FB{}", hex::encode_upper(&digest.as_ref()[..12]));
    let origin = var("EMAIL_BASE_URL").unwrap_or_else(|_| {
        if var("SPRING_PROFILES_ACTIVE").as_deref() == Ok("prod") {
            "https://localhost".to_owned()
        } else {
            "http://localhost".to_owned()
        }
    });
    let base = match origin.trim() {
        "" => "https://myscoutee.com",
        url => url.trim_end_matches('/'),
    };
    FacebookDataDeletionResponse {
        url: format!("{base}/api/auth/facebook/data-deletion/status?code={code}"),
        confirmation_code: code,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn facebook_deletion_proof() {
        let signed = "JKNNH6sR5FS_cX7rd2MQqCbQ7yuTr2qhD_1Eze7FQ4Q.eyJhbGdvcml0aG0iOiJITUFDLVNIQTI1NiIsInVzZXJfaWQiOiIxMjM0NTY3ODkwIn0";
        let invalid_algorithm = "WyYxtblOuaReqn-995DbcZtW00y9h_ifD0vhKWU9-rw.eyJhbGdvcml0aG0iOiJ1bmV4cGVjdGVkIiwidXNlcl9pZCI6IjEyMzQ1Njc4OTAifQ";
        let id = deletion_id(signed, "fixture").unwrap();
        assert_eq!(id, "1234567890");
        assert_eq!(
            confirmation(&id).confirmation_code,
            "FBC775E7B757EDE630CD0AA111"
        );
        assert!(deletion_id(signed, "different").is_none());
        assert!(deletion_id(&format!("{signed}a"), "fixture").is_none());
        assert!(deletion_id(invalid_algorithm, "fixture").is_none());
    }
}
