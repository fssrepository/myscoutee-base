use crate::domain::accounts::ProfileIdentityDto;
pub struct AuthenticatedActor {
    pub user_id: String,
    pub email: String,
    pub authorities: Vec<String>,
    pub identity: Option<ProfileIdentityDto>,
    pub account_credential: bool,
}
