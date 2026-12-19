use super::AuthenticatedActor;
use crate::common::bootstrap::Error;
pub trait BootstrapAccounts: Sync {
    fn load_or_create_bootstrap_operator(
        &self,
        email: &str,
    ) -> impl Future<Output = Result<Option<AuthenticatedActor>, Error>> + Send;
    fn load_stored_bootstrap_operator(
        &self,
        email: &str,
    ) -> impl Future<Output = Result<Option<AuthenticatedActor>, Error>> + Send;
}
