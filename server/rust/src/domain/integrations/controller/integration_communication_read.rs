use super::{integration_settings::Config, page_limit};
use crate::domain::{
    accounts::AccountLogin,
    chat::{
        controller::chats::ChatState,
        service::{chat::Chats, chat_page::PageQuery},
    },
    integrations::config::integration_token_authentication_filter::{Client, authenticate},
    notifications::service::user_notification::{Inbox, Window},
};
use axum::{
    Json, Router,
    extract::{FromRequestParts, Path, Query, State},
    http::{StatusCode, header, request::Parts},
    response::Response,
    routing::get,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone)]
pub struct Api {
    pub(super) login: Arc<AccountLogin>,
    pub(super) config: Config,
    chats: ChatState,
}

impl FromRequestParts<Api> for Client {
    type Rejection = StatusCode;
    async fn from_request_parts(parts: &mut Parts, api: &Api) -> Result<Self, StatusCode> {
        authenticate(&api.login, parts, api.config.workspace, false).await
    }
}

struct Reader(Client);
impl FromRequestParts<Api> for Reader {
    type Rejection = StatusCode;
    async fn from_request_parts(parts: &mut Parts, api: &Api) -> Result<Self, StatusCode> {
        let client = Client::from_request_parts(parts, api).await?;
        if !client.personal_read() {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(Self(client))
    }
}
impl Api {
    pub fn outbox(&self, client: &Client) -> crate::domain::notifications::Outbox<'_> {
        self.login.roles(client.demo).outbox
    }
    pub fn chats<'a>(&'a self, client: &'a Client) -> Chats<'a> {
        self.chats.clone().for_profile(
            &client.db,
            &self.login.databases.redis,
            client.demo,
            &client.profile,
        )
    }
}
pub(super) fn routes(login: Arc<AccountLogin>, config: Config, chats: ChatState) -> Router {
    let mut routes = config.product.map(|product| product()).unwrap_or_default();
    if config.webhook.is_some() {
        routes = routes.route(
            "/integrations/v1/watch",
            axum::routing::post(super::integration_api::watch),
        )
    }
    routes
        .route(
            "/integrations/v1/mcp/events",
            get(super::mcp_events::catalog),
        )
        .route(
            "/integrations/v1/mcp/events/subscribe",
            axum::routing::post(super::mcp_events::subscribe),
        )
        .route(
            "/integrations/v1/mcp/events/unsubscribe",
            axum::routing::post(super::mcp_events::unsubscribe),
        )
        .route(
            "/integrations/v1/connect",
            axum::routing::post(super::integration_api::connect),
        )
        .route(
            "/admin-client/v1/overview",
            get(super::admin_client::admin_client),
        )
        .route(
            "/integrations/v1/query/admin/overview",
            get(super::admin_client::role_read),
        )
        .route("/integrations/v1/chats", get(list))
        .route("/integrations/v1/chats/{id}", get(details))
        .route("/integrations/v1/chats/{id}/messages", get(messages))
        .route("/integrations/v1/notifications", get(notifications))
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response.headers_mut().insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
        .with_state(Api {
            login,
            config,
            chats,
        })
}

#[derive(Deserialize)]
struct Page {
    context: Option<String>,
    bucket: Option<String>,
    cursor: Option<String>,
    limit: Option<String>,
}
impl Page {
    fn limit(&self) -> Result<i32, StatusCode> {
        let n = self
            .limit
            .as_deref()
            .filter(|v| !v.is_empty())
            .unwrap_or("20")
            .parse()
            .map_err(|_| StatusCode::BAD_REQUEST)?;
        page_limit(n).map_err(|_| StatusCode::BAD_REQUEST)?;
        Ok(n)
    }
}
type Output = Result<Json<Value>, StatusCode>;
async fn list(State(api): State<Api>, Reader(client): Reader, Query(q): Query<Page>) -> Output {
    let limit = q.limit()?;
    api.chats(&client)
        .page(PageQuery::integration(
            q.context.unwrap_or_default(),
            q.cursor.unwrap_or_default(),
            limit,
        ))
        .await
        .map(Json)
}
async fn details(State(api): State<Api>, Reader(client): Reader, Path(id): Path<String>) -> Output {
    api.chats(&client).by_id(&id).await.map(Json)
}
async fn messages(
    State(api): State<Api>,
    Reader(client): Reader,
    Path(id): Path<String>,
    Query(q): Query<Page>,
) -> Output {
    api.chats(&client)
        .messages(
            &id,
            q.cursor.as_deref().unwrap_or_default(),
            "",
            q.limit()?,
            false,
        )
        .await
        .map(Json)
}
async fn notifications(
    State(api): State<Api>,
    Reader(client): Reader,
    Query(q): Query<Page>,
) -> Output {
    let limit = q.limit()?;
    let muted = client
        .profile
        .get_document("notificationPreferences")
        .and_then(|d| d.get_bool("muted"))
        .unwrap_or_default();
    let inbox = Inbox {
        db: client.db,
        recipient: client.identity.owner_user_id,
        account: muted.into(),
        community: api.config.workspace.is_some(),
    };
    inbox
        .page(Window::integration(q.bucket, q.cursor, limit))
        .await
        .map(Json)
}
