use crate::common::bootstrap::Error;
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    digest::{SHA256, digest},
    signature,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
pub fn canonical(allow_empty: bool, values: &[&str]) -> Result<Vec<u8>, Error> {
    let mut data = Vec::new();
    for s in values {
        if (!allow_empty && s.is_empty()) || s.contains(['\r', '\n']) {
            return Err("invalid canonical field".into());
        }
        data.extend_from_slice(s.as_bytes());
        data.push(b'\n')
    }
    Ok(data)
}
pub fn sha256(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(digest(&SHA256, bytes).as_ref()))
}
pub fn valid_hash(s: &str) -> bool {
    s.strip_prefix("sha256:").is_some_and(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}
pub fn utc_timestamp(s: &str) -> Result<OffsetDateTime, Error> {
    if !s.ends_with('Z') {
        return Err("expected UTC timestamp".into());
    }
    Ok(OffsetDateTime::parse(s, &Rfc3339)?)
}
pub fn standard_base64(s: &str) -> Result<Vec<u8>, Error> {
    let bytes = STANDARD.decode(s)?;
    if s.is_empty() || STANDARD.encode(&bytes) != s {
        return Err("noncanonical base64".into());
    }
    Ok(bytes)
}
pub struct PublicKey([u8; 32]);
impl PublicKey {
    const SPKI_PREFIX: &'static [u8] = &[
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    pub fn to_der(&self) -> Vec<u8> {
        [Self::SPKI_PREFIX, &self.0].concat()
    }

    pub fn parse(data: &[u8]) -> Result<Self, Error> {
        let decoded;
        let der = if let Ok(text) = std::str::from_utf8(data)
            && let Some(body) = text
                .trim()
                .strip_prefix("-----BEGIN PUBLIC KEY-----")
                .and_then(|v| v.strip_suffix("-----END PUBLIC KEY-----"))
        {
            decoded = standard_base64(&body.split_ascii_whitespace().collect::<String>())?;
            decoded.as_slice()
        } else {
            data
        };
        // Canonical SubjectPublicKeyInfo for id-Ed25519, absent parameters, 32-byte key.
        let raw = der
            .strip_prefix(Self::SPKI_PREFIX)
            .ok_or("invalid Ed25519 SPKI key")?;
        Ok(Self(raw.try_into()?))
    }
    pub fn verify(&self, message: &[u8], sig: &[u8]) -> bool {
        signature::UnparsedPublicKey::new(&signature::ED25519, self.0)
            .verify(message, sig)
            .is_ok()
    }
    pub fn verify_base64(&self, message: &[u8], signature: &str) -> Result<bool, Error> {
        let sig = standard_base64(signature)?;
        if sig.len() != 64 {
            return Err("invalid signature length".into());
        }
        Ok(self.verify(message, &sig))
    }
}
