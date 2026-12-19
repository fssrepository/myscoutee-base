use super::{
    integration_public_endpoint::resolve_endpoint,
    integration_token::{Tokens, hash},
    mcp_authorization::{OAuth, Workspace},
    mcp_event_callback as callback,
    mcp_event_catalog::*,
};
use crate::{
    common::iso,
    domain::{
        accounts::AccountLogin,
        integrations::{
            Delivery, Failure, IntegrationClientIdentity, IntegrationWebhookDelivery,
            McpEventSubscription as Subscription, Mode, Request, Subscribed,
            config::integration_token_authentication_filter::{Client, load_client},
            repository::queries,
        },
        platform::{SecretEncryption, service::DeploymentSecrets},
    },
};
use futures_util::future::BoxFuture;
use mongodb::{
    Database,
    bson::{DateTime, doc},
    error::{ErrorKind, WriteFailure},
};
use serde_json::{Value, json};
use std::fmt::Write;
use subtle::ConstantTimeEq;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

pub type EventOwnership = for<'a> fn(
    &'a Database,
    &'a str,
    &'a str,
    &'a str,
) -> BoxFuture<'a, mongodb::error::Result<bool>>;
pub struct Events<'a> {
    pub login: &'a AccountLogin,
    pub client: &'a Client,
    pub workspace: Option<Workspace>,
    pub ownership: Option<EventOwnership>,
    pub callbacks: &'a callback::Callbacks,
}
pub enum EventError {
    Storage,
    Protocol(Failure),
}
impl From<mongodb::error::Error> for EventError {
    fn from(e: mongodb::error::Error) -> Self {
        if matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000)
        {
            conflict()
        } else {
            Self::Storage
        }
    }
}
fn protocol(code: i32, message: &str, reason: &str) -> EventError {
    let key = if code == -32013 { "limit" } else { "reason" };
    EventError::Protocol(Failure {
        code,
        message: message.into(),
        data: [(key.into(), reason.into())].into(),
    })
}
fn invalid(reason: &str) -> EventError {
    protocol(-32602, "Invalid event subscription", reason)
}
fn denied() -> EventError {
    protocol(-32012, "Event access denied", "access_denied")
}
fn conflict() -> EventError {
    protocol(
        -32000,
        "Subscription changed concurrently; retry",
        "conflict",
    )
}
type Result<T> = std::result::Result<T, EventError>;
static SAVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn validate(r: &Request, product: bool, subscribing: bool) -> Result<(&str, &Delivery)> {
    let bad = || invalid("invalid_arguments");
    let resource = r
        .arguments
        .get("resourceId")
        .and_then(Value::as_str)
        .ok_or_else(bad)?;
    let delivery = r.delivery.as_ref().ok_or_else(bad)?;
    let valid_name = r.name == OPERATOR_ATTENTION
        || product
            && matches!(
                r.name.as_str(),
                ADMIN_ATTENTION | ASSET_CHANGED | EVENT_CHANGED | EVENT_ENCOUNTERS
            );
    if !valid_name
        || r.arguments.len() != 1
        || resource.is_empty()
        || resource.trim() != resource
        || resource.encode_utf16().count() > 200
        || delivery.mode != "webhook"
    {
        return Err(bad());
    }
    callback::callback_url(&delivery.url).map_err(|_| invalid("invalid_callback_url"))?;
    if subscribing {
        callback::sign(&delivery.secret, "", "", &[])
            .map_err(|_| invalid("invalid_signing_secret"))?;
    }
    if r.cursor.is_some() {
        return Err(invalid("replay_not_supported"));
    }
    Ok((resource, delivery))
}

fn identity(c: &IntegrationClientIdentity, url: &str, name: &str, resource: &str) -> String {
    let mut value = String::new();
    for part in [
        c.owner_user_id.as_str(),
        &c.token_id,
        &c.client_id,
        url,
        name,
        resource,
    ] {
        let _ = write!(value, "{}:{}", part.encode_utf16().count(), part);
    }
    format!("sub_{}", hash(&value))
}

pub async fn queue_full(
    db: &Database,
    owner: &str,
    additional: u64,
) -> mongodb::error::Result<bool> {
    let rows = db.collection::<IntegrationWebhookDelivery>(IntegrationWebhookDelivery::COLLECTION);
    let mut filter = doc! {"protocol":"mcp-events","status":{"$in":["PENDING","RETRY","SENDING"]}};
    for limit in [10000, 1000] {
        if limit == 1000 {
            filter.insert("ownerUserId", owner);
        }
        if rows.count_documents(filter.clone()).limit(limit).await? + additional >= limit {
            return Ok(true);
        }
    }
    Ok(false)
}

fn date(now: OffsetDateTime) -> DateTime {
    DateTime::from_millis((now.unix_timestamp_nanos() / 1_000_000) as i64)
}
pub(super) fn active(row: &Subscription, now: DateTime) -> bool {
    row.enabled && row.expires_at.is_some_and(|until| until > now)
}
pub(super) async fn save(db: &Database, mut row: Subscription, create: bool) -> Result<()> {
    let subscriptions = db.collection::<Subscription>(Subscription::COLLECTION);
    let previous = row.version;
    row.version = Some(previous.map_or(0, |v| v + 1));
    if create {
        subscriptions.insert_one(row).await?;
    } else if subscriptions
        .replace_one(doc! {"_id":&row.id,"version":previous}, row)
        .await?
        .matched_count
        != 1
    {
        return Err(conflict());
    }
    Ok(())
}

pub(super) async fn event_client(
    login: &AccountLogin,
    db: &Database,
    demo: bool,
    id: &IntegrationClientIdentity,
    workspace: Option<Workspace>,
) -> Result<Client> {
    let oauth = OAuth {
        tokens: Tokens {
            db,
            disable_webhooks: None,
        },
        endpoint: resolve_endpoint(db)
            .await
            .map_err(|_| EventError::Storage)?,
        manual_redirects: &login.config.manual_redirect_uris,
    };
    if !oauth
        .active_grant(&id.grant_id, &id.owner_user_id, &id.token_id, &id.client_id)
        .await
        .map_err(|_| EventError::Storage)?
    {
        return Err(denied());
    }
    let fresh = load_client(login, db, demo, id.clone(), workspace, false)
        .await
        .map_err(|code| {
            if code.is_server_error() {
                EventError::Storage
            } else {
                denied()
            }
        })?;
    if fresh.identity.access_mode != Mode::Full {
        return Err(denied());
    }
    Ok(fresh)
}

impl Events<'_> {
    pub(super) fn audience(&self, client: &Client) -> EventAudience {
        EventAudience {
            product: self.ownership.is_some(),
            admin: client.admin,
            operator: client.operator,
            group: client.group_name.is_some(),
        }
    }

    pub fn catalog(&self) -> Value {
        self.audience(self.client)
            .catalog(self.client.identity.access_mode)
    }

    pub async fn require_resource(
        &self,
        audience: EventAudience,
        name: &str,
        id: &str,
    ) -> Result<()> {
        if !audience.names().contains(&name) {
            return Err(denied());
        }
        if matches!(name, OPERATOR_ATTENTION | ADMIN_ATTENTION) {
            if id != "node" {
                return Err(denied());
            }
        } else if !self.ownership.ok_or_else(denied)?(
            &self.client.db,
            &self.client.identity.owner_user_id,
            name,
            id,
        )
        .await?
        {
            return Err(denied());
        }
        Ok(())
    }
    async fn refresh(&self) -> Result<EventAudience> {
        let fresh = event_client(
            self.login,
            &self.client.db,
            self.client.demo,
            &self.client.identity,
            self.workspace,
        )
        .await?;
        Ok(self.audience(&fresh))
    }
    async fn verify(&self, id: &str, d: &Delivery) -> Result<()> {
        let challenge = format!("{}{}", Uuid::new_v4(), Uuid::new_v4());
        let message_id = format!("msg_verification_{}", Uuid::new_v4());
        let body = json!({"type":"verification","challenge":challenge}).to_string();
        let failed = || protocol(-32015, "Callback verification failed", "challenge_failed");
        let reply = self
            .callbacks
            .send(
                callback::Request {
                    url: &d.url,
                    subscription_id: id,
                    message_id: &message_id,
                    body: body.as_bytes(),
                    secret: &d.secret,
                    previous_secret: None,
                    verification: true,
                },
                None,
            )
            .await
            .map_err(|error| {
                if error.to_string() == "throttled" {
                    protocol(
                        -32013,
                        "Callback verification is throttled; retry later",
                        "callback_rate",
                    )
                } else if error.is::<tokio::time::error::Elapsed>()
                    || error
                        .downcast_ref::<reqwest::Error>()
                        .is_some_and(|e| e.is_timeout())
                {
                    protocol(-32015, "Callback verification timed out", "timeout")
                } else {
                    failed()
                }
            })?;
        let body: Value = serde_json::from_slice(&reply.body).map_err(|_| failed())?;
        let echoed = body
            .get("challenge")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !(200..300).contains(&reply.status)
            || !bool::from(echoed.as_bytes().ct_eq(challenge.as_bytes()))
        {
            return Err(failed());
        }
        Ok(())
    }
    async fn check_limit(&self, now: DateTime) -> Result<()> {
        if queries::subscription_count(&self.client.db, &self.client.identity.owner_user_id, now)
            .await?
            >= 100
        {
            return Err(protocol(
                -32013,
                "Event subscription limit reached",
                "subscriptions",
            ));
        }
        Ok(())
    }

    pub async fn unsubscribe(&self, r: Request) -> Result<Value> {
        let (resource, d) = validate(&r, self.ownership.is_some(), false)?;
        let id = identity(&self.client.identity, &d.url, &r.name, resource);
        let db = &self.client.db;
        if let Some(mut row) = db
            .collection::<Subscription>(Subscription::COLLECTION)
            .find_one(doc! {"_id":id})
            .await?
        {
            row.enabled = false;
            row.generation = Uuid::new_v4().to_string();
            row.secret = None;
            row.previous_secret = None;
            row.verified_until = None;
            row.delete_after = Some(date(OffsetDateTime::now_utc() + Duration::days(7)));
            save(db, row, false).await?;
        }
        Ok(json!({}))
    }

    pub async fn subscribe(&self, r: Request) -> Result<Value> {
        let c = &self.client.identity;
        if c.access_mode != Mode::Full {
            return Err(denied());
        }
        let db = &self.client.db;
        let (resource, d) = validate(&r, self.ownership.is_some(), true)?;
        self.require_resource(self.audience(self.client), &r.name, resource)
            .await?;
        if queue_full(db, &c.owner_user_id, 0).await? {
            return Err(protocol(
                -32013,
                "Event delivery queue is full",
                "pending_deliveries",
            ));
        }
        let ttl_ms = r.ttl_ms.unwrap_or(86400000).min(86400000);
        if ttl_ms < 1 {
            return Err(invalid("invalid_ttl"));
        }
        let id = identity(c, &d.url, &r.name, resource);
        let existing = db
            .collection::<Subscription>(Subscription::COLLECTION)
            .find_one(doc! {"_id":&id})
            .await?;
        let create = existing.is_none();
        let mut row = existing.unwrap_or_default();
        let now = DateTime::now();
        if !active(&row, now) {
            self.check_limit(now).await?
        }
        let secret_hash = hash(&d.secret);
        let encrypted = DeploymentSecrets
            .encrypt(&format!("mcp-events/{id}"), &d.secret)
            .map_err(|_| EventError::Storage)?;
        let verified = queries::verified_callback(
            db,
            &c.owner_user_id,
            &c.token_id,
            &c.client_id,
            &d.url,
            &secret_hash,
            now,
        )
        .await?;
        let verified_until = if let Some(until) = verified.and_then(|s| s.verified_until) {
            until
        } else {
            self.verify(&id, d).await?;
            date(OffsetDateTime::now_utc() + Duration::minutes(5))
        };
        // A callback can outlive an authorization or a workspace membership.
        self.require_resource(self.refresh().await?, &r.name, resource)
            .await?;
        let _lock = SAVE.lock().await;
        let now = OffsetDateTime::now_utc();
        let activating = !active(&row, date(now));
        if activating {
            self.check_limit(date(now)).await?
        }
        if activating || row.grant_id != c.grant_id {
            row.generation = Uuid::new_v4().to_string()
        }
        if row.secret.is_some() && row.secret_hash != secret_hash {
            row.previous_secret = row.secret.take();
            row.previous_secret_until = Some(date(now + Duration::minutes(2)));
        } else if row
            .previous_secret_until
            .is_some_and(|until| until <= date(now))
        {
            row.previous_secret = None;
            row.previous_secret_until = None;
        }
        row.id = id.clone();
        row.owner_user_id = c.owner_user_id.clone();
        row.token_id = c.token_id.clone();
        row.client_id = c.client_id.clone();
        row.grant_id = c.grant_id.clone();
        row.name = r.name.clone();
        row.resource_id = resource.into();
        row.callback_url = d.url.clone();
        row.secret = Some(encrypted);
        row.secret_hash = secret_hash;
        row.verified_until = Some(verified_until);
        let expires = now + Duration::milliseconds(ttl_ms);
        row.expires_at = Some(date(expires));
        row.delete_after = Some(date(expires + Duration::days(7)));
        let truncated = row.truncated;
        row.truncated = false;
        row.enabled = true;
        save(db, row, create).await?;
        Ok(json!(Subscribed {
            id,
            refresh_before: iso(expires),
            cursor: None,
            truncated
        }))
    }
}

#[test]
fn mcp_subscription() {
    let mut c = IntegrationClientIdentity {
        owner_user_id: "alice".into(),
        token_id: "token-a".into(),
        client_id: "shared-chatgpt".into(),
        scope: "mcp".into(),
        grant_id: "grant".into(),
        access_mode: Mode::Full,
    };
    let mut r:Request=serde_json::from_value(json!({"name":EVENT_CHANGED,"arguments":{"resourceId":"event-a"},"delivery":{"mode":"webhook","url":"https://callback.example/chat-a"}})).unwrap();
    assert!(validate(&r, true, false).is_ok());
    assert!(validate(&r, true, true).is_err());
    assert!(validate(&r, false, false).is_err());
    let url = &r.delivery.as_ref().unwrap().url;
    assert_eq!(
        identity(&c, url, &r.name, "event-a"),
        "sub_v44H4oAOH8E99gpthPRCdNgEmXOuxK_9TPY1807aaz8"
    );
    assert_eq!(
        identity(&c, url, &r.name, "🏃-á"),
        "sub_pjQMCGkGuvf2aUr_5UnpjGlCG9eVc2YTVlQqYhdIHP4"
    );
    c.owner_user_id = "bob".into();
    assert_ne!(
        identity(&c, url, &r.name, "event-a"),
        "sub_v44H4oAOH8E99gpthPRCdNgEmXOuxK_9TPY1807aaz8"
    );
    r.cursor = Some(String::new());
    assert!(validate(&r, true, false).is_err());
}

fn matching_subscription(
    row: &Subscription,
    d: &IntegrationWebhookDelivery,
    now: DateTime,
) -> bool {
    active(row, now)
        && row.generation == d.subscription_generation
        && row.owner_user_id == d.owner_user_id
        && row.name == d.event_type
        && row.resource_id == d.resource_external_id
}

pub async fn deliver(
    login: &AccountLogin,
    db: &Database,
    demo: bool,
    workspace: Option<Workspace>,
    ownership: Option<EventOwnership>,
    callbacks: &callback::Callbacks,
    d: &IntegrationWebhookDelivery,
    permit: Option<callback::DeliveryPermit<'_>>,
) -> std::result::Result<u16, crate::common::bootstrap::Error> {
    if !login.databases.shared && login.config.mcp_demo_enabled() != demo {
        return Ok(410);
    }
    let Some(mut row) = db
        .collection::<Subscription>(Subscription::COLLECTION)
        .find_one(doc! {"_id":&d.subscription_id})
        .await?
        .filter(|s| matching_subscription(s, d, DateTime::now()))
    else {
        return Ok(410);
    };
    let id = IntegrationClientIdentity {
        owner_user_id: row.owner_user_id.clone(),
        token_id: row.token_id.clone(),
        client_id: row.client_id.clone(),
        scope: super::integration_token::MCP.into(),
        grant_id: row.grant_id.clone(),
        access_mode: Mode::Full,
    };
    let client = match event_client(login, db, demo, &id, workspace).await {
        Ok(c) => c,
        Err(EventError::Protocol(_)) => return Ok(410),
        Err(EventError::Storage) => return Err("authorization lookup failed".into()),
    };
    let events = Events {
        client: &client,
        login,
        workspace,
        ownership,
        callbacks,
    };
    match events
        .require_resource(events.audience(&client), &row.name, &row.resource_id)
        .await
    {
        Ok(()) => {}
        Err(EventError::Protocol(_)) => return Ok(410),
        Err(EventError::Storage) => return Err("resource lookup failed".into()),
    }
    let Some(key) = row.secret.as_ref() else {
        return Ok(410);
    };
    let purpose = format!("mcp-events/{}", row.id);
    let secret = DeploymentSecrets.decrypt(&purpose, key)?;
    let previous = if row
        .previous_secret_until
        .is_some_and(|t| t > DateTime::now())
    {
        row.previous_secret
            .as_ref()
            .map(|old| DeploymentSecrets.decrypt(&purpose, old))
            .transpose()?
    } else {
        None
    };
    let response = callbacks
        .send(
            callback::Request {
                url: &row.callback_url,
                subscription_id: &row.id,
                message_id: &d.id,
                body: d.payload_json.as_bytes(),
                secret: &secret,
                previous_secret: previous.as_deref(),
                verification: false,
            },
            permit,
        )
        .await?;
    if response.status == 410 {
        row.enabled = false;
        row.secret = None;
        row.previous_secret = None;
        row.verified_until = None;
        row.generation = Uuid::new_v4().to_string();
        row.delete_after = Some(date(OffsetDateTime::now_utc() + Duration::days(7)));
        save(db, row, false)
            .await
            .map_err(|_| "subscription update failed")?;
    }
    Ok(response.status)
}

#[test]
fn mcp_delivery_generation() {
    let now = DateTime::now();
    let mut sub = Subscription {
        owner_user_id: "alice".into(),
        enabled: true,
        generation: "first".into(),
        name: OPERATOR_ATTENTION.into(),
        resource_id: "node".into(),
        expires_at: Some(DateTime::from_millis(now.timestamp_millis() + 60000)),
        ..Default::default()
    };
    let row = IntegrationWebhookDelivery {
        owner_user_id: "alice".into(),
        subscription_generation: "first".into(),
        event_type: OPERATOR_ATTENTION.into(),
        resource_external_id: "node".into(),
        ..Default::default()
    };
    assert!(matching_subscription(&sub, &row, now));
    sub.generation = "second".into();
    assert!(!matching_subscription(&sub, &row, now));
}
