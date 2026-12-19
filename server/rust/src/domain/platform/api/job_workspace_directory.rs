use crate::common::bootstrap::Error;
pub trait JobWorkspaceDirectory: Sync {
    fn workspace_base_ids(
        &self,
    ) -> impl Future<Output = Result<std::collections::BTreeMap<String, String>, Error>> + Send;
    fn job_group_for_workspace(
        &self,
        workspace_id: &str,
    ) -> impl Future<Output = Result<String, Error>> + Send;
}
