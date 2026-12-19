use crate::common::bootstrap::env_or;
use crate::{
    common::bootstrap::Error,
    domain::platform::{EmailPurpose, EmailSecrets, EncryptedSecret, SecretEncryption},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use ring::rand::{SecureRandom, SystemRandom};
use ring::{aead, digest};
use std::{fs::OpenOptions, io::Read, os::unix::fs::OpenOptionsExt};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

fn decode(data: &[u8]) -> Option<Vec<u8>> {
    STANDARD
        .decode(data)
        .or_else(|_| STANDARD_NO_PAD.decode(data))
        .ok()
}
fn key() -> Option<Zeroizing<Vec<u8>>> {
    let path = env_or(
        "OPERATOR_CONFIGURATION_MASTER_KEY_PATH",
        "/etc/myscoutee/configuration/deployment-master-key",
    );
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut raw = Zeroizing::new(Vec::new());
    file.take(4097).read_to_end(&mut raw).ok()?;
    if raw.len() > 4096 {
        return None;
    }
    let trimmed = raw.trim_ascii();
    let decoded = if trimmed.len() == 64 && trimmed.iter().all(u8::is_ascii_hexdigit) {
        Zeroizing::new(hex::decode(trimmed).ok()?)
    } else if let Some(value) = decode(trimmed) {
        Zeroizing::new(value)
    } else {
        raw
    };
    (decoded.len() == 32).then_some(decoded)
}

const ALGORITHM: &str = "AES-256-GCM";
pub struct DeploymentSecrets;

fn deployment_cipher(purpose: &str) -> Result<(aead::LessSafeKey, String, String), Error> {
    if purpose.trim().is_empty() {
        return Err("empty secret purpose".into());
    }
    let key = key().ok_or("deployment master key unavailable")?;
    let id = format!(
        "sha256:{}",
        hex::encode(digest::digest(&digest::SHA256, &key))
    );
    let cipher =
        aead::UnboundKey::new(&aead::AES_256_GCM, &key).map_err(|_| "invalid deployment key")?;
    Ok((
        aead::LessSafeKey::new(cipher),
        id,
        format!("myscoutee/deployment-configuration/v1/{}", purpose.trim()),
    ))
}
impl DeploymentSecrets {
    pub(super) fn key_available(&self) -> bool {
        key().is_some()
    }
    pub(super) fn open(
        &self,
        purpose: &str,
        env: &EncryptedSecret,
    ) -> Result<Zeroizing<Vec<u8>>, Error> {
        let (cipher, id, aad) = deployment_cipher(purpose)?;
        if env.algorithm != ALGORITHM || !bool::from(id.as_bytes().ct_eq(env.key_id.as_bytes())) {
            return Err("unsupported deployment key".into());
        }
        let nonce = decode(env.nonce.as_bytes()).ok_or("invalid deployment nonce")?;
        let nonce = aead::Nonce::try_assume_unique_for_key(&nonce)
            .map_err(|_| "invalid deployment nonce")?;
        let mut data = Zeroizing::new(
            decode(env.ciphertext.as_bytes()).ok_or("invalid deployment ciphertext")?,
        );
        if data.len() <= 16 {
            return Err("invalid deployment ciphertext".into());
        }
        let len = cipher
            .open_in_place(nonce, aead::Aad::from(aad.as_bytes()), &mut data)
            .map_err(|_| "invalid deployment secret")?
            .len();
        data.truncate(len);
        Ok(data)
    }
    pub fn verify(&self, purpose: &str, env: &EncryptedSecret) -> Result<(), Error> {
        self.open(purpose, env).map(drop)
    }
}
impl SecretEncryption for DeploymentSecrets {
    fn encrypt(&self, purpose: &str, plaintext: &str) -> Result<EncryptedSecret, Error> {
        if plaintext.trim().is_empty() {
            return Err("blank deployment secret".into());
        }
        let (cipher, key_id, aad) = deployment_cipher(purpose)?;
        let mut nonce = [0u8; 12];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| "deployment nonce unavailable")?;
        let mut data = Zeroizing::new(plaintext.as_bytes().to_vec());
        cipher
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(aad.as_bytes()),
                &mut *data,
            )
            .map_err(|_| "secret encryption unavailable")?;
        Ok(EncryptedSecret {
            algorithm: ALGORITHM.into(),
            key_id,
            nonce: STANDARD.encode(nonce),
            ciphertext: STANDARD.encode(&*data),
        })
    }
    fn decrypt(&self, purpose: &str, env: &EncryptedSecret) -> Result<String, Error> {
        let bytes = self.open(purpose, env)?;
        Ok(std::str::from_utf8(&bytes)?.to_owned())
    }
}
impl EmailSecrets for DeploymentSecrets {
    async fn encrypt_email_secret(
        &self,
        purpose: EmailPurpose,
        plaintext: &str,
    ) -> Result<EncryptedSecret, Error> {
        self.encrypt(purpose.aad(), plaintext)
    }
    async fn decrypt_email_secret(
        &self,
        purpose: EmailPurpose,
        envelope: Option<&EncryptedSecret>,
    ) -> Result<Option<String>, Error> {
        envelope
            .map(|env| self.decrypt(purpose.aad(), env))
            .transpose()
    }
}
