use super::id;
use crate::{
    common::{
        bootstrap::{Databases, Error},
        transport::{Binding, JobScope, Principal, Receipt, Remote, endpoint},
    },
    domain::accounts::{
        Devices, Recipient, Sender, TokenCleanup, repository::notification_profiles as profiles,
    },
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
    account_ids: Option<Vec<String>>,
    invalid_tokens: Option<Vec<String>>,
    muted: Option<bool>,
    delta: Option<i32>,
}
#[derive(Clone, Copy)]
enum Operation {
    Recipients,
    Cleanup,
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
        Operation::Cleanup => {
            let (Some(ids), Some(tokens)) = (q.account_ids, q.invalid_tokens) else {
                return invalid();
            };
            if ids.is_empty()
                || ids.len() > 4096
                || !ids.iter().all(|v| id(v))
                || tokens.is_empty()
                || tokens.len() > 4096
                || tokens.iter().any(|t| t.trim().is_empty() || t.len() > 8192)
            {
                return invalid();
            }
            let bad = tokens.into_iter().collect();
            return endpoint(
                Devices(db)
                    .remove_invalid(&ids, &bad)
                    .await
                    .map(|(n, c)| json!({"removedTokens":n,"changedUsers":c})),
                FAILURE,
            );
        }
        Operation::Recipients | Operation::Senders => {
            let Some(ids) = q.ids else { return invalid() };
            if ids.len() > 4096 || !ids.iter().all(|v| id(v)) {
                return invalid();
            }
            if matches!(operation, Operation::Recipients) {
                return endpoint(
                    profiles::recipients(db, &ids)
                        .await
                        .map(|values| json!({"values":values}))
                        .map_err(Into::into),
                    FAILURE,
                );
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
        ("recipients", Operation::Recipients),
        ("remove-invalid-push-tokens", Operation::Cleanup),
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
    pub async fn recipients(&self, ids: &[String]) -> Result<Vec<Recipient>, Error> {
        #[derive(Deserialize)]
        struct Recipients {
            values: Vec<Recipient>,
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let result: Recipients = self.call("recipients", json!({"ids":ids})).await?;
        Ok(result.values)
    }

    pub async fn remove_invalid_push_tokens(
        &self,
        ids: &[String],
        bad: &std::collections::HashSet<String>,
    ) -> Result<TokenCleanup, Error> {
        if ids.is_empty() || bad.is_empty() {
            return Ok(TokenCleanup::default());
        }
        self.call(
            "remove-invalid-push-tokens",
            json!({"accountIds":ids,"invalidTokens":bad}),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::common::transport::{Client, MODE_HEADER};
    use axum::http::HeaderMap;
    use std::time::Duration;
    #[tokio::test]
    async fn delivery_uses_account_owner() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app=Router::new()
 .route(&format!("{ROOT}recipients"),post(|h:HeaderMap,Json(q):Json<Command>|async move{
 assert!(q.scope.valid());
 assert_eq!(h[MODE_HEADER],q.ids.unwrap()[0]);
 Json(json!({"values":[{"userId":"fixture","hasDeliveryLocation":true,"devices":[{"deviceId":"phone","token":"ios:old","enabled":true}]}]}))
 }))
 .route(&format!("{ROOT}increment-unread-counter"),post(|h:HeaderMap,Json(q):Json<Command>|async move{
 assert!(q.scope.valid());
 assert_eq!(h[MODE_HEADER],q.account_id.unwrap());
 assert!(matches!(q.delta, Some(1 | -1)));
 Json(json!({"completed":true}))
 }))
 .route(&format!("{ROOT}remove-invalid-push-tokens"),post(|h:HeaderMap,Json(q):Json<Command>|async move{
 assert!(q.scope.valid());
 assert_eq!(h[MODE_HEADER],q.account_ids.unwrap()[0]);
 assert_eq!(q.invalid_tokens.unwrap(),["ios:old"]);
 Json(json!({"removedTokens":1,"changedUsers":1}))
 }));
        let owner = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let timeout = Duration::from_secs(1);
        let client = Client::new(
            &format!("http://{address}"),
            "x".repeat(43),
            true,
            timeout,
            timeout,
        )
        .unwrap();
        for mode in ["REAL", "DEMO"] {
            let r = RemoteNotifications(client.for_mode(mode == "DEMO"));
            let rows = r.recipients(&[mode.into()]).await.unwrap();
            assert!(rows[0].has_delivery_location);
            assert_eq!(rows[0].devices[0].token, "ios:old");
            for delta in [1, -1] {
                r.increment_unread_counter(mode, delta).await.unwrap();
            }
            let result = r
                .remove_invalid_push_tokens(&[mode.into()], &["ios:old".into()].into())
                .await
                .unwrap();
            assert_eq!((result.removed_tokens, result.changed_users), (1, 1));
        }
        owner.abort();
        let _ = owner.await;
        assert!(
            RemoteNotifications(client.for_mode(true))
                .recipients(&["DEMO".into()])
                .await
                .is_err()
        );
    }
}
