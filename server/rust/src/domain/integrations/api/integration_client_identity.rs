#[derive(Clone)]
pub struct IntegrationClientIdentity {
    pub owner_user_id: String,
    pub token_id: String,
    pub client_id: String,
    pub scope: String,
    pub grant_id: String,
    pub access_mode: crate::domain::integrations::Mode,
}
