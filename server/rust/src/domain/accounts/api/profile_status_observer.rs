use crate::common::bootstrap::Error;
pub trait ProfileStatusObserver: Sync {
    fn on_profile_status_changed(
        &self,
        user_id: &str,
    ) -> impl Future<Output = Result<(), Error>> + Send;
}
