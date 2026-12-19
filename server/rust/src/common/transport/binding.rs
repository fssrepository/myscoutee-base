use super::{Client, Internal, Mode, Remote, bounded};
use crate::common::bootstrap::{Databases, Error};
use axum::{Router, middleware};
use serde::{Deserialize, Serialize};
use std::{env, sync::Arc, time::Duration};

pub struct Binding {
    pub name: &'static str,
    pub credential: &'static str,
}
impl Binding {
    fn setting(&self, key: &str) -> Result<String, Error> {
        let prefix = self.name.replace('-', "_").to_ascii_uppercase();
        Ok(env::var(format!("MYSCOUTEE_REMOTE_{prefix}_{key}"))?)
    }
    pub fn client(&self) -> Result<Arc<Client>, Error> {
        Ok(Arc::new(Client::new(
            &self.setting("URL")?,
            self.setting(self.credential)?,
            self.setting("ALLOW_INSECURE_HTTP")
                .is_ok_and(|v| v == "true"),
            Duration::from_secs(2),
            Duration::from_secs(10),
        )?))
    }
    pub fn protect(&self, router: Router) -> Result<Router, Error> {
        let guard = Internal::new(
            [(self.name.into(), self.setting(self.credential)?)].into(),
            self.name.into(),
        )?;
        Ok(router.route_layer(middleware::from_fn_with_state(
            Arc::new(guard),
            Internal::verify,
        )))
    }
}
impl Client {
    pub fn for_mode(&self, demo: bool) -> Remote<'_> {
        Remote {
            client: self,
            mode: if demo { Mode::Demo } else { Mode::Real },
        }
    }
}
impl Mode {
    pub fn database(self, db: &Databases) -> &mongodb::Database {
        match self {
            Mode::Real => &db.real,
            Mode::Demo => &db.demo,
        }
    }
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobScope {
    pub active: bool,
    pub group_id: Option<String>,
}
impl JobScope {
    pub fn valid(&self) -> bool {
        self.group_id
            .as_ref()
            .is_none_or(|id| self.active && bounded(id, 512))
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserCommand {
    pub scope: JobScope,
    pub user_id: String,
}
impl UserCommand {
    pub fn valid(&self) -> bool {
        self.scope.valid()
            && self
                .scope
                .group_id
                .as_ref()
                .is_none_or(|id| !id.trim().is_empty())
            && !self.user_id.trim().is_empty()
            && bounded(&self.user_id, 512)
    }
}
#[derive(Serialize, Deserialize)]
pub struct Receipt {
    pub completed: bool,
}
