#[derive(serde::Serialize)]
pub struct FacebookDataDeletionResponse {
    pub url: String,
    pub confirmation_code: String,
}
