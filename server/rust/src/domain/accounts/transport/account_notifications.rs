use super::id;
use crate::{
    common::{
        bootstrap::{Databases, Error},
        transport::{Binding, JobScope, Principal, Receipt, Remote, endpoint},
    },
    domain::accounts::{Sender, repository::notification_profiles as profiles},
};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};

pub const NOTIFICATIONS: Binding = Binding {
    name: "account-notifications",
    credential: "COMMAND_TOKEN",
};
const ROOT: &str = "/_internal/v1/accounts/account-notifications/";
const FAILURE: &str = "ACCOUNT_NOTIFICATIONS_OUTCOME_UNKNOWN";
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    scope: JobScope,
    id: Option<String>,
    ids: Option<Vec<String>>,
    account_id: Option<String>,
    muted: Option<bool>,
    delta: Option<i32>,
}
#[derive(Clone, Copy)]
enum Operation {
    Senders,
    Muted,
    SetMuted,
    Increment,
}

async fn handle(
    State((db, operation)): State<(Databases, Operation)>,
    Extension(p): Extension<Principal>,
    input: Result<Json<Command>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let invalid = || {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"code":"INVALID_REQUEST"})),
        )
            .into_response()
    };
    let Ok(Json(q)) = input else { return invalid() };
    if !q.scope.valid() {
        return invalid();
    }
    let db = p.mode.database(&db);
    let account = q.account_id.as_deref().unwrap_or_default();
    let result = match operation {
        Operation::Senders => {
            let Some(ids) = q.ids else { return invalid() };
            if ids.len() > 4096 || !ids.iter().all(|v| id(v)) {
                return invalid();
            }
            profiles::senders(db, &ids)
                .await
                .map(|values| json!({"values":values}))
        }
        Operation::Muted => {
            let Some(value) = q.id.filter(|v| id(v)) else {
                return invalid();
            };
            profiles::muted(db, &value)
                .await
                .map(|value| json!({"value":value}))
        }
        Operation::SetMuted => {
            let Some(muted) = q.muted.filter(|_| id(account)) else {
                return invalid();
            };
            profiles::set_muted(db, account, muted)
                .await
                .map(|_| json!({"completed":true}))
        }
        Operation::Increment => {
            let Some(delta) = q.delta.filter(|_| id(account)) else {
                return invalid();
            };
            profiles::increment_unread_counter(db, account, delta)
                .await
                .map(|_| json!({"completed":true}))
        }
    };
    endpoint(result.map_err(Into::into), FAILURE)
}
pub fn routes(db: &Databases) -> Result<Router, Error> {
    let mut app = Router::new();
    for (suffix, op) in [
        ("senders", Operation::Senders),
        ("muted", Operation::Muted),
        ("set-muted", Operation::SetMuted),
        ("increment-unread-counter", Operation::Increment),
    ] {
        app = app.route(
            &format!("{ROOT}{suffix}"),
            post(handle).with_state((db.clone(), op)),
        );
    }
    NOTIFICATIONS.protect(app.layer(DefaultBodyLimit::max(2 << 20)))
}

pub struct RemoteNotifications<'a>(pub Remote<'a>);
impl RemoteNotifications<'_> {
    async fn call<T: serde::de::DeserializeOwned>(
        &self,
        op: &str,
        mut command: Value,
    ) -> Result<T, Error> {
        command["scope"] = json!(JobScope::default());
        self.0
            .post(
                &format!("{ROOT}{op}"),
                &format!("account-notifications.{op}"),
                2 << 20,
                16 << 20,
                &command,
            )
            .await
    }
    pub async fn senders(&self, ids: &[String]) -> Result<Vec<Sender>, Error> {
        #[derive(Deserialize)]
        struct Senders {
            values: Vec<Sender>,
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let result: Senders = self.call("senders", json!({"ids":ids})).await?;
        Ok(result.values)
    }
    pub async fn muted(&self, id: &str) -> Result<bool, Error> {
        #[derive(Deserialize)]
        struct Decision {
            value: bool,
        }
        let result: Decision = self.call("muted", json!({"id":id})).await?;
        Ok(result.value)
    }
    async fn write(&self, op: &str, command: Value) -> Result<(), Error> {
        let receipt: Receipt = self.call(op, command).await?;
        if !receipt.completed {
            return Err("incomplete account notification command".into());
        }
        Ok(())
    }
    pub async fn set_muted(&self, id: &str, value: bool) -> Result<(), Error> {
        self.write("set-muted", json!({"accountId":id,"muted":value}))
            .await
    }
    pub async fn increment_unread_counter(&self, id: &str, delta: i32) -> Result<(), Error> {
        if delta == 0 {
            return Ok(());
        }
        self.write(
            "increment-unread-counter",
            json!({"accountId":id,"delta":delta}),
        )
        .await
    }
}
