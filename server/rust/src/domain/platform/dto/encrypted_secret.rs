#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EncryptedSecret {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub algorithm: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub key_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub nonce: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub ciphertext: String,
}
