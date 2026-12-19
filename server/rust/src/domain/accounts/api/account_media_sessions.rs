#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaToken {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub hash: String,
}

use crate::common::bootstrap::Error;
pub trait MediaSessions: Sync {
    fn authenticate_media_token(
        &self,
        user: &str,
        hash: &str,
    ) -> impl Future<Output = Result<Option<String>, Error>> + Send;
    fn media_token(
        &self,
        user: &str,
        session: &str,
    ) -> impl Future<Output = Result<Option<MediaToken>, Error>> + Send;
    fn replace_media_token(
        &self,
        user: &str,
        session: &str,
        hash: &str,
    ) -> impl Future<Output = Result<bool, Error>> + Send;
}
