use super::id;
use crate::{
    common::{
        bootstrap::{Databases, Error},
        transport::{Binding, JobScope, Principal, Remote, bounded, endpoint},
    },
    domain::accounts::{Consent, Consents},
};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

pub const CONSENTS: Binding = Binding {
    name: "account-consents",
    credential: "COMMAND_TOKEN",
};
const ROOT: &str = "/_internal/v1/accounts/account-consents/";
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    scope: JobScope,
    user_id: String,
    revision_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    optional_sections: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct Reply {
    resolved: bool,
    value: Option<Consent>,
}

#[derive(Clone, Copy)]
enum Operation {
    Revision,
    Latest,
    Record,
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
    let user = &q.user_id;
    let revision = q.revision_id.as_deref().unwrap_or_default();
    if !q.scope.valid() || !id(user) || !bounded(revision, 512) {
        return invalid();
    }
    let owner = Consents(p.mode.database(&db));
    let result = match operation {
        Operation::Latest => owner.latest(user).await,
        Operation::Revision => owner.for_revision_or_latest(user, revision).await,
        Operation::Record => {
            let Some(version) = q.version else {
                return invalid();
            };
            let optional = q.optional_sections.unwrap_or_default();
            let source = q.source.as_deref().unwrap_or_default();
            if !id(revision)
                || optional.len() > 4096
                || optional.iter().any(|v| !bounded(v, 512))
                || !bounded(source, 8192)
            {
                return invalid();
            }
            owner
                .record(user, revision, version, optional, source)
                .await
                .map(Some)
        }
    };
    endpoint(
        result
            .map(|value| Reply {
                resolved: true,
                value,
            })
            .map_err(Into::into),
        "ACCOUNT_CONSENTS_UNAVAILABLE",
    )
}
pub fn routes(db: &Databases) -> Result<Router, Error> {
    let mut app = Router::new();
    for (suffix, op) in [
        ("revision", Operation::Revision),
        ("latest", Operation::Latest),
        ("record", Operation::Record),
    ] {
        app = app.route(
            &format!("{ROOT}{suffix}"),
            post(handle).with_state((db.clone(), op)),
        );
    }
    CONSENTS.protect(app.layer(DefaultBodyLimit::max(2 << 20)))
}

pub struct RemoteConsents<'a>(pub Remote<'a>);
impl RemoteConsents<'_> {
    async fn call(&self, op: &str, q: Command) -> Result<Option<Consent>, Error> {
        let result: Reply = self
            .0
            .post(
                &format!("{ROOT}{op}"),
                &format!("account-consents.{op}"),
                2 << 20,
                8 << 20,
                &q,
            )
            .await?;
        if !result.resolved {
            return Err("unresolved account consent".into());
        }
        Ok(result.value)
    }
    pub async fn for_revision_or_latest(
        &self,
        user: &str,
        revision: &str,
    ) -> Result<Option<Consent>, Error> {
        self.call(
            "revision",
            Command {
                scope: JobScope::default(),
                user_id: user.into(),
                revision_id: Some(revision.into()),
                version: None,
                optional_sections: None,
                source: None,
            },
        )
        .await
    }
    pub async fn record(
        &self,
        user: &str,
        revision: &str,
        version: i32,
        optional: Vec<String>,
        source: &str,
    ) -> Result<Consent, Error> {
        self.call(
            "record",
            Command {
                scope: JobScope::default(),
                user_id: user.into(),
                revision_id: Some(revision.into()),
                version: Some(version),
                optional_sections: Some(optional),
                source: Some(source.into()),
            },
        )
        .await?
        .ok_or_else(|| "missing recorded consent".into())
    }
}
