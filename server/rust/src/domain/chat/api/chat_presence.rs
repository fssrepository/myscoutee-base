use crate::common::bootstrap::Error;
pub trait ChatPresence: Sync {
    fn is_user_connected(
        &self,
        chat_id: &str,
        user_id: &str,
    ) -> impl Future<Output = Result<bool, Error>> + Send;
}
