use crate::common::bootstrap::Error;
use crate::domain::integrations::IntegrationAccess;
pub trait AccountIntegrationAccess: Sync {
    fn update_integration_access(
        &self,
        owner: &str,
        revision: i64,
        value: &IntegrationAccess,
    ) -> impl Future<Output = Result<i64, Error>> + Send;
}
