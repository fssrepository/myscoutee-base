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

#[cfg(test)]
mod admin_tests {
    use super::*;
    use super::super::admin_client::{AdminClient, admin_client, role_read};
    use crate::{
        common::{bootstrap::Databases, redis},
        domain::integrations::service::integration_token::{ADMIN, API},
        mongo_test::{Mongo, cursor},
    };
    use axum::{extract::ConnectInfo, http::Request};
    use mongodb::bson::{Document, doc};
    use serde_json::json;

    async fn fixture(settings: Document, replies: Vec<Document>) -> (Mongo, Api) {
        let mut rows = vec![
            cursor("deploymentConfigurations", vec![]),
            cursor("appSettings", vec![settings]),
        ];
        rows.extend(replies);
        let mongo = Mongo::new(rows).await;
        let db = Databases {
            real: mongo.db.clone(), demo: mongo.db.clone(), shared: true,
            changes: Default::default(), demo_changes: Default::default(),
            redis: redis::Client::new("127.0.0.1:0").unwrap(),
        };
        let login = Arc::new(AccountLogin::start(&db).await.unwrap());
        (mongo, Api { login, config: Config::default(), chats: ChatState::for_test() })
    }

    fn parts() -> Parts {
        Request::builder()
            .header("authorization", "Bearer msc_fixture")
            .header("x-myscoutee-client-id", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
            .header("x-forwarded-for", "192.0.2.2, 192.0.2.1")
            .extension(ConnectInfo("127.0.0.1:8810".parse::<std::net::SocketAddr>().unwrap()))
            .body(()).unwrap().into_parts().0
    }

    fn token(scope: &str) -> Document {
        doc! {"ok":1,"value":{"_id":"key","ownerUserId":"owner","expiresAtIso":"2099-01-01T00:00:00Z",
                              "scope":scope,"claimedAtIso":"2026-01-01T00:00:00Z"}}
    }

    fn profile() -> Document {
        doc! {"userId":"owner","email":"Admin@example.test","hostTier":"Admin",
              "activities":{"adminJobs":3,"chat":{"all":9}}}
    }

    #[tokio::test]
    async fn both_scopes_use_the_token_owner_and_check_live_permissions() {
        let settings = doc! {"adminEmails":["admin@example.test"],"adminAccessEnabled":true};
        let mut reader = profile();
        reader.insert("integrationAccess", doc! {"clients":{"key":"READ"},"revision":3_i64});
        let mut member = reader.clone();
        member.insert("hostTier", "Member");
        let mut secondary = reader.clone();
        secondary.insert("accountUserId", "parent");
        let rows = vec![
            token(ADMIN), cursor("users", vec![profile()]), cursor("chats", vec![doc! {"dateIso":"recent"}]),
            token(API), cursor("users", vec![profile()]),
            token(API), cursor("users", vec![member]),
            token(API), cursor("users", vec![secondary]),
            token(API), cursor("users", vec![reader.clone()]), cursor("chats", vec![]),
            token(API), cursor("users", vec![reader]), doc! {"ok":0,"code":13,"errmsg":"offline"},
        ];
        let (mongo, api) = fixture(settings, rows).await;
        let admin = AdminClient::from_request_parts(&mut parts(), &api).await.unwrap();
        let response = admin_client(State(api.clone()), admin).await.unwrap();
        assert_eq!(response.0, json!({"attention":{"unreadVersion":"recent","unreadMessages":9,"failedJobs":3}}));
        for _ in 0..3 {
            let client = Client::from_request_parts(&mut parts(), &api).await.unwrap();
            assert_eq!(role_read(State(api.clone()), client).await.unwrap_err(), StatusCode::FORBIDDEN);
        }
        let client = Client::from_request_parts(&mut parts(), &api).await.unwrap();
        let response = role_read(State(api.clone()), client).await.unwrap();
        assert_eq!(response.0["attention"]["unreadVersion"], "");
        let client = Client::from_request_parts(&mut parts(), &api).await.unwrap();
        assert_eq!(role_read(State(api), client).await.unwrap_err(), StatusCode::SERVICE_UNAVAILABLE);
        let commands = mongo.commands();
        for (index, scope) in [(2, ADMIN), (5, API)] {
            let filter = commands[index].get_document("query").unwrap();
            if scope == ADMIN {
                assert_eq!(filter.get_str("scope").unwrap(), ADMIN);
            } else {
                assert_eq!(filter.get_document("scope").unwrap(), &doc! {"$in":[null,"",API]});
            }
            assert_eq!(commands[index + 1].get_document("filter").unwrap(), &doc! {"userId":"owner"});
        }
    }

    #[tokio::test]
    async fn malformed_access_cannot_fall_back_to_default_client_permissions() {
        let mut rows = vec![];
        for change in [
            doc! {"status":"B"}, doc! {"hostTier":"Member","admin":true}, doc! {"integrationAccess":42},
            doc! {"integrationAccess":{"clients":false}}, doc! {"integrationAccess":{"clients":{"key":1}}},
            doc! {"integrationAccess":{"clients":{"key":"blocked"}}}, doc! {"integrationAccess":{"mcp":false}},
            doc! {"integrationAccess":{"revision":"bad"}},
        ] {
            let mut user = profile();
            user.extend(change);
            rows.extend([token(ADMIN), cursor("users", vec![user])]);
        }
        rows.extend([token(ADMIN), cursor("users", vec![]), token(API), cursor("users", vec![])]);
        let (mongo, api) = fixture(doc! {}, rows).await;
        for _ in 0..9 {
            assert_eq!(AdminClient::from_request_parts(&mut parts(), &api).await.err(), Some(StatusCode::FORBIDDEN));
        }
        assert_eq!(Client::from_request_parts(&mut parts(), &api).await.err(), Some(StatusCode::UNAUTHORIZED));
        assert!(mongo.commands().iter().all(|c| c.get_str("find").ok() != Some("chats")));
    }

    #[tokio::test]
    async fn admin_email_requires_explicit_activation() {
        let mut row = profile();
        row.insert("integrationAccess", doc! {"clients":{"key":"FULL"},"revision":1,"mcp":"write"});
        let (mongo, api) = fixture(doc! {"adminEmails":["admin@example.test"]},
            vec![token(API), cursor("users", vec![row])]).await;
        let client = Client::from_request_parts(&mut parts(), &api).await.unwrap();
        assert!(!client.admin);
        assert!(client.personal_read());
        assert_eq!(role_read(State(api), client).await.unwrap_err(), StatusCode::FORBIDDEN);
        assert_eq!(mongo.commands().len(), 4);
    }
}
