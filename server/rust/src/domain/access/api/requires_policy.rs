pub struct Policy<'a> {
    pub key: &'a str,
    pub actor: &'a str,
    pub subject: &'a str,
    pub resource_id: &'a str,
}
pub enum PolicyMode {
    All,
    Any,
}
pub struct Requirement<'a> {
    pub mode: PolicyMode,
    pub skip_when_authentication_optional: bool,
    pub policies: &'a [Policy<'a>],
}
impl<'a> Requirement<'a> {
    pub async fn allows<E, F: Future<Output = Result<bool, E>>>(
        &self,
        optional: bool,
        mut check: impl FnMut(Policy<'a>) -> F,
    ) -> Result<bool, E> {
        if optional && self.skip_when_authentication_optional {
            return Ok(true);
        }
        if self.policies.is_empty() {
            return Ok(false);
        }
        let any = matches!(self.mode, PolicyMode::Any);
        for p in self.policies {
            let allowed = check(Policy {
                key: p.key,
                actor: p.actor.trim(),
                subject: p.subject.trim(),
                resource_id: p.resource_id.trim(),
            })
            .await?;
            if allowed == any {
                return Ok(allowed);
            }
        }
        Ok(!any)
    }
}
pub trait RegionSecurity {
    fn enabled(&self) -> bool;
}
pub trait ConsentAuthorization {
    fn can_current_actor_submit_privacy_consent(
        &self,
        user: &str,
    ) -> impl Future<Output = Result<bool, crate::common::bootstrap::Error>> + Send;
}
