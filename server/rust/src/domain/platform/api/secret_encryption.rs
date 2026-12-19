use crate::{common::bootstrap::Error, domain::platform::EncryptedSecret};
pub trait SecretEncryption {
    fn encrypt(&self, purpose: &str, plaintext: &str) -> Result<EncryptedSecret, Error>;
    fn decrypt(&self, purpose: &str, envelope: &EncryptedSecret) -> Result<String, Error>;
}
