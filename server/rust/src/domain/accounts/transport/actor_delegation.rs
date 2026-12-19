use super::{ClientPolicy, Operation, id};
use crate::{
    common::{
        bootstrap::Error,
        transport::{Mode, bounded},
    },
    domain::accounts::Principal,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as URL},
};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
    signature::{self, KeyPair, RsaKeyPair},
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, env};
use time::OffsetDateTime;
use x509_parser::prelude::{FromDer, SubjectPublicKeyInfo};

const ISSUER: &str = "myscoutee:accounts:delegation:v1";

#[derive(Serialize, Deserialize)]
pub struct Claims {
    pub iss: String,
    pub sub: String,
    pub aud: Vec<String>,
    pub iat: i64,
    pub nbf: i64,
    pub exp: i64,
    pub jti: String,
    pub account: String,
    pub workspace: String,
    pub account_present: bool,
    pub workspace_present: bool,
    pub authority_version: u8,
    pub email: String,
    pub authorities: Vec<String>,
    pub mode: Mode,
    pub method: String,
    pub path: String,
    pub body_sha256: String,
}
impl Claims {
    fn valid(&self) -> bool {
        id(&self.sub)
            && self.authority_version == 1
            && (self.account_present || self.account.is_empty())
            && (self.workspace_present || self.workspace.is_empty())
            && bounded(&self.account, 512)
            && bounded(&self.workspace, 512)
            && bounded(&self.email, 512)
            && self.authorities.len() <= 64
            && self
                .authorities
                .iter()
                .all(|v| !v.trim().is_empty() && bounded(v, 256))
    }
}
pub fn random_id() -> Result<String, Error> {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "randomness unavailable")?;
    Ok(URL.encode(bytes))
}
pub(super) fn hash(data: &[u8]) -> String {
    digest::digest(&digest::SHA256, data)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub struct Verifier(Vec<u8>);
pub struct Issuer {
    key: RsaKeyPair,
    pub clients: HashMap<String, ClientPolicy>,
}
impl Verifier {
    pub fn new() -> Result<Self, Error> {
        let der = STANDARD.decode(env::var("MYSCOUTEE_DELEGATION_PUBLIC_KEY")?)?;
        let (rest, info) =
            SubjectPublicKeyInfo::from_der(&der).map_err(|_| "invalid delegation public key")?;
        let key = info.parsed().map_err(|_| "invalid delegation public key")?;
        if !rest.is_empty()
            || !matches!(key, x509_parser::public_key::PublicKey::RSA(_))
            || key.key_size() < 2048
        {
            return Err("invalid delegation public key".into());
        }
        Ok(Self(info.subject_public_key.data.to_vec()))
    }
    pub fn verify(
        &self,
        token: &str,
        mode: Mode,
        op: &Operation,
        body: &[u8],
    ) -> Result<Claims, Error> {
        if token.len() > 8192 {
            return Err("oversized authorization".into());
        }
        let (message, sig) = token.rsplit_once('.').ok_or("missing signature")?;
        let (header, payload) = message.split_once('.').ok_or("missing payload")?;
        let header: serde_json::Value = serde_json::from_slice(&URL.decode(header)?)?;
        if header["alg"] != "RS256" {
            return Err("unexpected authorization algorithm".into());
        }
        signature::UnparsedPublicKey::new(&signature::RSA_PKCS1_2048_8192_SHA256, &self.0)
            .verify(message.as_bytes(), &URL.decode(sig)?)
            .map_err(|_| "invalid authorization")?;
        let c: Claims = serde_json::from_slice(&URL.decode(payload)?)?;
        let now = OffsetDateTime::now_utc().unix_timestamp();
        if !c.valid()
            || c.iss != ISSUER
            || c.aud.len() != 1
            || c.aud[0] != op.audience
            || c.method != op.method
            || c.path != op.path
            || c.body_sha256 != hash(body)
            || c.mode != mode
            || c.jti.is_empty()
            || c.iat <= 0
            || c.nbf <= 0
            || c.iat > now + 2
            || c.nbf > now + 2
            || c.exp <= now
            || c.exp > c.iat + 30
        {
            return Err("invalid actor delegation".into());
        }
        Ok(c)
    }
}
impl Issuer {
    pub fn new() -> Result<Self, Error> {
        let key = RsaKeyPair::from_pkcs8(
            &STANDARD.decode(env::var("MYSCOUTEE_DELEGATION_PRIVATE_KEY")?)?,
        )
        .map_err(|_| "invalid issuer key")?;
        let clients: HashMap<String, ClientPolicy> =
            serde_json::from_str(&env::var("MYSCOUTEE_DELEGATION_CLIENTS_JSON")?)?;
        if key.public_key().as_ref() != Verifier::new()?.0.as_slice()
            || clients.is_empty()
            || !clients.values().all(ClientPolicy::valid)
        {
            return Err("invalid delegation configuration".into());
        }
        Ok(Self { key, clients })
    }
    pub fn issue(
        &self,
        p: &Principal,
        mode: Mode,
        op: Operation,
        body: &[u8],
    ) -> Result<String, Error> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let user = p.user.as_ref().ok_or("missing selected profile")?;
        let account = user.get_str("accountUserId").ok();
        let workspace = user.get_str("workspaceGroupId").ok();
        let c = Claims {
            iss: ISSUER.into(),
            sub: p.actor.user_id.clone(),
            aud: vec![op.audience],
            iat: now,
            nbf: now,
            exp: now + 30,
            jti: random_id()?,
            account: account.unwrap_or_default().into(),
            account_present: account.is_some(),
            workspace: workspace.unwrap_or_default().into(),
            workspace_present: workspace.is_some(),
            authority_version: 1,
            email: p.actor.email.clone(),
            authorities: p.actor.authorities.clone(),
            mode,
            method: op.method,
            path: op.path,
            body_sha256: hash(body),
        };
        self.encode(c)
    }
    pub(super) fn encode(&self, c: Claims) -> Result<String, Error> {
        if !c.valid() {
            return Err("invalid delegation claims".into());
        }
        let header = URL.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
        let input = format!("{header}.{}", URL.encode(serde_json::to_vec(&c)?));
        let mut sig = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &signature::RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                input.as_bytes(),
                &mut sig,
            )
            .map_err(|_| "cannot sign delegation")?;
        let token = format!("{input}.{}", URL.encode(sig));
        if token.len() > 8192 {
            return Err("oversized authorization".into());
        }
        Ok(token)
    }
}
