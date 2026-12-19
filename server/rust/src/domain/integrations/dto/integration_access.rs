#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IntegrationAccess {
    pub revision: i64,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub mcp: Mode,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub clients: std::collections::BTreeMap<String, Mode>,
}

#[derive(
    Default,
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    serde::Deserialize,
    serde::Serialize,
)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Blocked,
    Write,
    Read,
    Full,
}
impl Mode {
    pub fn allows_read(self) -> bool {
        matches!(self, Self::Read | Self::Full)
    }
}
impl IntegrationAccess {
    pub fn effective(&self, token_id: &str, mcp_client: bool) -> Mode {
        let m = self.clients.get(token_id).copied().unwrap_or(Mode::Write);
        if mcp_client { m.min(self.mcp) } else { m }
    }
}
