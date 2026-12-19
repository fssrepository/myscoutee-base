#[derive(Default)]
pub struct RegionSecurityProperties {
    pub enabled: bool,
}
impl RegionSecurityProperties {
    pub fn load() -> Self {
        Self {
            enabled: std::env::var("AUTH_REGION_SECURITY_ENABLED")
                .is_ok_and(|v| v.eq_ignore_ascii_case("true")),
        }
    }
}
impl crate::domain::access::RegionSecurity for RegionSecurityProperties {
    fn enabled(&self) -> bool {
        self.enabled
    }
}
