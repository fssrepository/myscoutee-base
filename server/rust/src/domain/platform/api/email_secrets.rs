use crate::{common::bootstrap::Error, domain::platform::EncryptedSecret};
#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum EmailPurpose {
    Provider,
    Unsubscribe,
}
impl EmailPurpose {
    pub fn aad(self) -> &'static str {
        match self {
            Self::Provider => "operator-email-provider",
            Self::Unsubscribe => "email-unsubscribe-v1",
        }
    }
}
pub trait EmailSecrets {
    fn encrypt_email_secret(
        &self,
        purpose: EmailPurpose,
        plaintext: &str,
    ) -> impl Future<Output = Result<EncryptedSecret, Error>> + Send;
    fn decrypt_email_secret(
        &self,
        purpose: EmailPurpose,
        envelope: Option<&EncryptedSecret>,
    ) -> impl Future<Output = Result<Option<String>, Error>> + Send;
}
