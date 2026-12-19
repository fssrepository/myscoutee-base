use crate::{common::bootstrap::Error, domain::accounts::ProfileIdentityDto};
pub trait SelectedProfile: Sync {
    fn resolve_selected_identity(
        &self,
        requested: &str,
    ) -> impl Future<Output = Result<Option<ProfileIdentityDto>, Error>> + Send;
    fn resolve_selected_user_id(
        &self,
        requested: &str,
    ) -> impl Future<Output = Result<Option<String>, Error>> + Send {
        async move {
            Ok(self
                .resolve_selected_identity(requested)
                .await?
                .map(|v| v.user_id))
        }
    }
}
