use crate::common::bootstrap::Error;
pub trait AccountDevices: Sync {
    fn register(
        &self,
        user_id: &str,
        device_id: &str,
        firebase_token: &str,
        platform: &str,
        enabled: Option<bool>,
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn remove(
        &self,
        user_id: &str,
        device_id: &str,
        firebase_token: &str,
    ) -> impl Future<Output = Result<(), Error>> + Send;
}
