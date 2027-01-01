use super::{
    DeploymentSecrets,
    deployment_firebase_runtime::{integer, present, text},
};
use crate::domain::platform::SecretEncryption;
use axum::http::StatusCode;
use mongodb::bson::{self, Bson, Document, doc};
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};
use url::Url;

const BAD: StatusCode = StatusCode::BAD_REQUEST;
type Fields = HashMap<String, Option<String>>;
pub type Exchange = fn(&str, bool) -> bool;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Branding {
    product_name: String,
    logo_character_index: Option<i32>,
    logo_url: String,
    home_label: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationUpdate {
    admin_emails: Vec<String>,
    social_links: Vec<Fields>,
    branding: Branding,
    privacy_contact: Option<Fields>,
    integration: Option<Fields>,
    payment: Option<Fields>,
    firebase: Option<Fields>,
}

pub(crate) static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$").unwrap());
static HOST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?$").unwrap()
});

fn value<'a>(fields: &'a Fields, key: &str, max: usize) -> Result<Option<&'a str>, StatusCode> {
    let Some(raw) = fields.get(key).and_then(Option::as_deref) else {
        return Ok(None);
    };
    if raw.encode_utf16().count() > max {
        return Err(BAD);
    }
    Ok(Some(raw.trim()))
}
fn public<'a>(fields: &'a Fields, key: &str, max: usize) -> Result<&'a str, StatusCode> {
    let s = value(fields, key, max)?.unwrap_or_default();
    if s.chars().any(char::is_control) {
        return Err(BAD);
    }
    Ok(s)
}
fn valid_logo(s: &str) -> bool {
    if matches!(s, "" | "assets/logo/heart.webp" | "assets/logo/heart.png") {
        return true;
    }
    s.strip_prefix("/media/public?").is_some_and(|q| {
        !s.contains([' ', '#', '\\'])
            && !s.chars().any(char::is_control)
            && q.split('&')
                .any(|p| p.strip_prefix("key=").is_some_and(|k| !k.is_empty()))
    })
}

pub(crate) fn social_url(href: &str) -> Option<Url> {
    // WHATWG parsing normalizes empty user info and a missing authority away.
    let authority = href.split_once("://")?.1.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') || href.contains([' ', '\\']) {
        return None;
    }
    let url = Url::parse(href).ok()?;
    (url.scheme() == "https").then_some(url)
}

fn base_url(s: &str) -> Result<&str, StatusCode> {
    if s.is_empty() {
        return Ok(s);
    }
    let url = Url::parse(s).map_err(|_| BAD)?;
    let host = url.host_str().ok_or(BAD)?;
    let local = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    let (_, rest) = s.split_once("://").ok_or(BAD)?;
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    if !(url.scheme() == "https" || local && url.scheme() == "http")
        || authority.is_empty()
        || authority.contains('@')
        || s.contains(['?', '#', ' ', '\\'])
        || s.chars().any(char::is_control)
        || percent_encoding::percent_decode_str(path)
            .decode_utf8_lossy()
            .contains("..")
    {
        return Err(BAD);
    }
    Ok(s.trim_end_matches('/'))
}

impl ConfigurationUpdate {
    pub fn normalize(&self) -> Result<(Vec<String>, Vec<Document>), StatusCode> {
        if self.admin_emails.len() > 32 || self.social_links.len() > 12 {
            return Err(BAD);
        }
        let mut admins = Vec::new();
        for raw in &self.admin_emails {
            let email = raw.trim().to_lowercase();
            if raw.encode_utf16().count() > 254
                || email.chars().any(char::is_whitespace)
                || !email.split_once('@').is_some_and(|(user, domain)| {
                    !user.is_empty() && !domain.is_empty() && !domain.contains('@')
                })
            {
                return Err(BAD);
            }
            if !admins.contains(&email) {
                admins.push(email)
            }
        }
        let mut links = Vec::new();
        let mut urls = HashSet::new();
        for link in &self.social_links {
            let provider = public(link, "provider", 32)?.to_lowercase();
            let label = public(link, "label", 80)?;
            let href = public(link, "url", 2048)?;
            let icon = public(link, "icon", 64)?;
            let handle = public(link, "handle", 80)?;
            if provider.is_empty() || label.is_empty() {
                return Err(BAD);
            }
            let item = doc! {"provider":provider,"label":label,"url":href,
            "icon":(!icon.is_empty()).then_some(icon),"handle":(!handle.is_empty()).then_some(handle)};
            if links.contains(&item) {
                continue;
            }
            let url = social_url(href).ok_or(BAD)?;
            let (_, rest) = href.split_once("://").ok_or(BAD)?;
            let suffix = &rest[rest.find(['/', '?', '#']).unwrap_or(rest.len())..];
            let key = (
                url.host_str().ok_or(BAD)?.to_ascii_lowercase(),
                url.port(),
                suffix.to_owned(),
            );
            if !urls.insert(key) {
                return Err(BAD);
            }
            links.push(item)
        }
        Ok((admins, links))
    }

    pub fn apply(
        &self,
        row: &mut Document,
        providers: Option<&[Value]>,
        demo: bool,
        exchange: Option<Exchange>,
    ) -> Result<(), StatusCode> {
        let b = &self.branding;
        let name = b.product_name.trim();
        let index = b.logo_character_index.unwrap_or(0);
        let logo = b.logo_url.trim();
        if name.is_empty()
            || b.product_name.encode_utf16().count() > 80
            || name.chars().any(char::is_control)
            || index < -1
            || index >= name.chars().count() as i32
            || b.home_label
                .as_ref()
                .is_some_and(|h| h.encode_utf16().count() > 120)
            || b.logo_url.encode_utf16().count() > 2048
            || !valid_logo(logo)
        {
            return Err(BAD);
        }
        let brand = row.get_document_mut("branding").map_err(|_| BAD)?;
        let rev = integer(brand, "revision")
            .ok_or(BAD)?
            .checked_add(1)
            .ok_or(StatusCode::CONFLICT)?;
        brand.insert("productName", name);
        brand.insert("logoCharacterIndex", index);
        brand.insert("logoUrl", logo);
        brand.insert("revision", rev);
        if let Some(fields) = &self.privacy_contact {
            let owner = public(fields, "dataControllerName", 160)?;
            let email = public(fields, "privacyContactEmail", 254)?.to_lowercase();
            if owner.is_empty() != email.is_empty() || !email.is_empty() && !EMAIL.is_match(&email)
            {
                return Err(BAD);
            }
            row.insert(
                "privacyContact",
                doc! {"dataControllerName":owner,"privacyContactEmail":email},
            );
        }
        if let Some(fields) = &self.integration {
            let base = base_url(public(fields, "publicBaseUrl", 2048)?)?;
            row.insert("integration", doc! {"publicBaseUrl":base});
        }
        if let (Some(providers), Some(fields)) = (providers, &self.payment) {
            apply_payment(
                row.get_document_mut("payment").map_err(|_| BAD)?,
                fields,
                providers,
                demo,
                exchange.ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
            )?
        }
        if let Some(fields) = &self.firebase {
            apply_firebase(row.get_document_mut("firebase").map_err(|_| BAD)?, fields)?
        }
        Ok(())
    }
}

fn encrypted(purpose: &str, secret: &str) -> Result<Document, StatusCode> {
    let enc = DeploymentSecrets
        .encrypt(purpose, secret)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    bson::to_document(&enc).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

fn apply_firebase(f: &mut Document, fields: &Fields) -> Result<(), StatusCode> {
    let mut web = f.get_document("publicClient").cloned().unwrap_or_default();
    let mut changed = false;
    for (field, limit) in [
        ("projectId", 160),
        ("apiKey", 256),
        ("authDomain", 253),
        ("storageBucket", 512),
        ("messagingSenderId", 64),
        ("appId", 256),
        ("measurementId", 64),
        ("vapidKey", 512),
    ] {
        if !fields.get(field).is_some_and(Option::is_some) {
            continue;
        }
        let mut s = public(fields, field, limit)?.to_string();
        if field == "authDomain" && !s.is_empty() {
            if !HOST.is_match(&s) {
                return Err(BAD);
            }
            s.make_ascii_lowercase();
        }
        let dst = if field == "projectId" {
            &mut *f
        } else {
            &mut web
        };
        changed |= dst.get_str(field).ok() != Some(&s);
        dst.insert(field, s);
    }
    f.insert("publicClient", web);
    for kind in ["authentication", "messaging"] {
        if let Some(plain) =
            value(fields, &format!("{kind}Credential"), 65536)?.filter(|s| !s.is_empty())
        {
            f.insert(
                format!("{kind}CredentialEnvelope"),
                encrypted(&format!("firebase-{kind}-credential"), plain)?,
            );
            changed = true;
        }
    }
    if changed {
        let rev = integer(f, "revision")
            .unwrap_or(0)
            .checked_add(1)
            .ok_or(StatusCode::CONFLICT)?;
        f.insert("revision", rev);
        f.insert("active", false);
        for key in [
            "authenticationTestedAt",
            "messagingTestedAt",
            "authenticationTestedRevision",
            "messagingTestedRevision",
            "activatedAt",
        ] {
            f.insert(key, Bson::Null);
        }
    }
    Ok(())
}

fn apply_payment(
    p: &mut Document,
    fields: &Fields,
    providers: &[Value],
    demo: bool,
    exchange: Exchange,
) -> Result<(), StatusCode> {
    if let Some(raw) = value(fields, "exchangeRateUrl", 2048)? {
        if !exchange(raw, demo) {
            return Err(BAD);
        }
        p.insert("exchangeRateUrl", raw);
    }
    let id = value(fields, "providerId", 64)?
        .unwrap_or_default()
        .to_lowercase();
    if !id.is_empty() && !providers.iter().any(|e| e["id"] == id) {
        return Err(BAD);
    }
    let changed = !id.eq_ignore_ascii_case(text(p, "providerId"));
    let plain = value(fields, "credential", 16384)?.unwrap_or_default();
    let base = match value(fields, "publicBaseUrl", 2048)? {
        Some(s) => base_url(s)?,
        None => text(p, "publicBaseUrl"),
    }
    .to_owned();
    let merchant = value(fields, "merchantAccount", 254)?
        .unwrap_or_else(|| text(p, "merchantAccount"))
        .to_owned();
    if id == "barion" && !merchant.is_empty() && !EMAIL.is_match(&merchant)
        || id.is_empty() && !plain.is_empty()
    {
        return Err(BAD);
    }
    if id.is_empty() {
        for key in [
            "providerId",
            "publicBaseUrl",
            "merchantAccount",
            "credentialEnvelope",
            "credentialMask",
        ] {
            p.insert(key, Bson::Null);
        }
        return Ok(());
    }
    if (!plain.is_empty() || !changed && present(p, "credentialEnvelope"))
        && (base.is_empty() || id == "barion" && merchant.is_empty())
    {
        return Err(BAD);
    }
    p.insert("providerId", &id);
    p.insert("publicBaseUrl", base);
    p.insert("merchantAccount", merchant);
    if !plain.is_empty() {
        let mask = if plain.chars().count() > 4 {
            &plain[plain.char_indices().rev().nth(3).unwrap().0..]
        } else {
            ""
        };
        p.insert(
            "credentialEnvelope",
            encrypted(&format!("payment-credential/{id}"), plain)?,
        );
        p.insert("credentialMask", format!("••••{mask}"));
    } else if changed {
        p.insert("credentialEnvelope", Bson::Null);
        p.insert("credentialMask", Bson::Null);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn configuration_changes() {
        let update:ConfigurationUpdate=serde_json::from_str(r#"{"adminEmails":["Test@example.org","test@example.org"],"socialLinks":[],"branding":{"productName":"Å😀","logoCharacterIndex":1,"logoUrl":""},"payment":{"providerId":"barion"},"firebase":{"authDomain":"EXAMPLE.ORG"}}"#).unwrap();
        let (admins, _) = update.normalize().unwrap();
        assert_eq!(admins, ["test@example.org"]);
        let mut row = doc! {"branding":{"homeLabel":"Home","revision":2i64},
        "payment":{"providerId":"stripe","credentialEnvelope":{},"credentialMask":"••••1234"},
        "firebase":{"revision":4i64,"active":true,"authenticationTestedRevision":4i64,"messagingTestedRevision":4i64}};
        update
            .apply(
                &mut row,
                Some(&[json!({"id":"barion"})]),
                false,
                Some(|_, _| false),
            )
            .unwrap();
        let p = row.get_document("payment").unwrap();
        assert!(!present(p, "credentialEnvelope") && !present(p, "credentialMask"));
        assert_eq!(text(p, "providerId"), "barion");
        let f = row.get_document_mut("firebase").unwrap();
        assert_eq!(integer(f, "revision"), Some(5));
        assert!(
            !f.get_bool("active").unwrap()
                && !present(f, "authenticationTestedRevision")
                && !present(f, "messagingTestedRevision")
        );
        f.insert("active", true);
        apply_firebase(f, update.firebase.as_ref().unwrap()).unwrap();
        assert!(f.get_bool("active").unwrap());
        assert_eq!(integer(f, "revision"), Some(5));
        assert!(base_url("https://example.org/a/%2e%2e/b").is_err());
    }
}
