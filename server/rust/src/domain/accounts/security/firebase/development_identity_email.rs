use crate::common::bootstrap::Error;
use crate::common::name_uuid;
pub fn development_identity_email(profile: &str) -> Result<String, Error> {
    if profile.trim().is_empty() {
        return Err("A profile id is required for a development identity email.".into());
    }
    Ok(format!(
        "member+{}@myscoutee.local",
        name_uuid(profile.trim()).replace('-', "")
    ))
}
