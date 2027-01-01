use crate::common::changes::Changes;
use crate::common::controller::mobile_build_response_advice::Builds;
use axum::{
    Json, Router,
    body::HttpBody,
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use mongodb::{
    Client, Database,
    bson::doc,
    options::{ClientOptions, Credential, ServerAddress},
};
use serde_json::json;
use std::{
    env,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{net::TcpListener, signal, time::timeout};

pub type Error = Box<dyn std::error::Error + Send + Sync>;

pub fn env_or(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default.into())
}

pub(crate) fn websocket_origins(prod: bool) -> Vec<String> {
    let configured = env_or("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS", "");
    origin_patterns(prod, &configured)
}

fn origin_patterns(prod: bool, configured: &str) -> Vec<String> {
    let raw = match (configured, prod) {
        ("", true) => "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080",
        ("", false) => "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200",
        (value, _) => value,
    };
    crate::common::distinct_ids(raw.split([',', ';', ' ']))
}

#[test]
fn websocket_origin_profiles_and_overrides() {
    assert!(origin_patterns(false, "").contains(&"http://localhost:4200".into()));
    let prod = origin_patterns(true, "");
    assert!(prod.contains(&"https://localhost".into()));
    assert!(!prod.contains(&"http://localhost:4200".into()));
    assert_eq!(origin_patterns(true, "a, b;c d a"), ["a", "b", "c", "d"]);
}

async fn connect(name: &str, uri: &str, prod: bool) -> Result<Database, Error> {
    let mut options = if uri.is_empty() {
        let mut config = ClientOptions::default();
        let host = env_or("MONGODB_HOST", if prod { "mongodb" } else { "localhost" });
        let port = env_or("MONGODB_PORT", "27017").parse::<u16>()?;
        config.hosts = vec![ServerAddress::parse(format!("{host}:{port}"))?];
        config.credential = Some(
            Credential::builder()
                .username(env_or(
                    "MONGODB_USERNAME",
                    &env_or("MONGO_APP_USERNAME", "guest"),
                ))
                .password(env_or(
                    "MONGODB_PASSWORD",
                    &env_or("MONGO_APP_PASSWORD", "guest"),
                ))
                .source(name.to_owned())
                .build(),
        );
        config.repl_set_name = env::var("MONGODB_REPLICA_SET")
            .ok()
            .filter(|s| !s.is_empty());
        config
    } else {
        ClientOptions::parse(uri).await?
    };
    options.max_pool_size.get_or_insert(32);
    options.server_selection_timeout = Some(Duration::from_secs(5));
    Ok(Client::with_options(options)?.database(name))
}

#[derive(Clone)]
pub struct Databases {
    pub real: Database,
    pub demo: Database,
    pub shared: bool,
    pub changes: Changes,
    pub demo_changes: Changes,
    pub redis: crate::common::redis::Client,
}
impl Databases {
    pub async fn open() -> Result<Self, Error> {
        let prod = env_or("SPRING_PROFILES_ACTIVE", "dev") == "prod";
        let name = env_or(
            "MONGODB_DATABASE",
            if prod { "production_db" } else { "demo_db" },
        );
        let demo_name = env_or("MONGODB_DEMO_DATABASE", &name);
        let uri = env_or("SPRING_MONGODB_URI", "");
        let demo_uri = env_or("MONGODB_DEMO_URI", "");
        let shared = name == demo_name && uri == demo_uri;
        let real = connect(&name, &uri, prod).await?;
        let demo = if shared {
            real.clone()
        } else {
            connect(&demo_name, &demo_uri, prod).await?
        };
        let redis = format!(
            "{}:{}",
            env_or(
                "SPRING_DATA_REDIS_HOST",
                if prod { "redis" } else { "localhost" }
            ),
            env_or("SPRING_DATA_REDIS_PORT", "6379")
        );
        let changes = Changes::default();
        let demo_changes = if shared {
            changes.clone()
        } else {
            Changes::default()
        };
        Ok(Self {
            changes,
            demo_changes,
            real,
            demo,
            shared,
            redis: crate::common::redis::Client::new(&redis)?,
        })
    }

    pub fn select(&self, headers: &HeaderMap, session: &str) -> &Database {
        if is_demo(headers, session) {
            &self.demo
        } else {
            &self.real
        }
    }

    pub(crate) async fn ready(&self) -> Result<(), Error> {
        self.real.run_command(doc! {"ping":1}).await?;
        if !self.redis.ready().await {
            return Err("Redis unavailable".into());
        }
        Ok(())
    }
}

pub fn allowed_demo(path: &str, headers: &HeaderMap, session: &str) -> bool {
    let path = path.trim();
    !path.is_empty()
        && is_demo(headers, session)
        && ![
            "/admin",
            "/api/admin",
            "/operator",
            "/api/operator",
            "/metrics",
            "/shutdown",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}
pub fn resolve_demo(path: &str, headers: &HeaderMap, session: &str, mcp_demo: bool) -> bool {
    if matches!(path, "/media/private" | "/api/media/private") {
        return crate::common::security::media::cookie(headers).starts_with("demo.");
    }
    if path.starts_with("/mcp/oauth/")
        || path.starts_with("/api/mcp/oauth/")
        || header(headers, "authorization").starts_with("Bearer mca_")
    {
        return mcp_demo;
    }
    path.ends_with("/auth/demo-users") || is_demo(headers, session)
}

pub fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
}
pub fn is_demo(headers: &HeaderMap, session: &str) -> bool {
    header(headers, "x-app-session-kind")
        .trim()
        .eq_ignore_ascii_case("demo")
        || session.trim().eq_ignore_ascii_case("demo")
}
async fn health(State(db): State<Databases>) -> (StatusCode, Json<serde_json::Value>) {
    let up = matches!(
        timeout(Duration::from_secs(3), db.ready()).await,
        Ok(Ok(()))
    );
    let (code, status) = if up {
        (StatusCode::OK, "UP")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "DOWN")
    };
    (
        code,
        Json(json!({"status":status,"groups":["liveness","readiness"]})),
    )
}
async fn response_headers(
    State(builds): State<Arc<Mutex<Builds>>>,
    request: Request,
    next: Next,
) -> Response {
    let mobile = if request.uri().path() != "/health"
        && header(request.headers(), "user-agent").contains("MyScouteeBuild/")
    {
        builds
            .lock()
            .unwrap()
            .advertise(header(request.headers(), "user-agent"))
    } else {
        None
    };
    let uri = request.uri().clone();
    let mut response = next.run(request).await;
    let status = response.status();
    // Preserve endpoint-specific responses, including the OAuth error contract.
    if status == StatusCode::BAD_REQUEST && response.body().size_hint().exact() == Some(0) {
        let body = Json(json!({
            "timestamp": crate::common::util::iso(time::OffsetDateTime::now_utc()),
            "status": status.as_u16(), "error": status.canonical_reason(), "path": uri.path(),
        }))
        .into_response();
        response
            .headers_mut()
            .remove(axum::http::header::CONTENT_LENGTH);
        response.headers_mut().extend(body.headers().clone());
        *response.body_mut() = body.into_body();
    }
    let h = response.headers_mut();
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("referrer-policy", "strict-origin-when-cross-origin"),
        (
            "permissions-policy",
            "geolocation=(), microphone=(), camera=()",
        ),
        (
            "cache-control",
            "no-cache, no-store, max-age=0, must-revalidate",
        ),
    ] {
        h.entry(name)
            .or_insert(axum::http::HeaderValue::from_static(value));
    }
    if let Some(value) = mobile.and_then(|m| m.parse().ok()) {
        h.insert("x-myscoutee-mobile-build", value);
    }
    response
}
pub async fn shutdown() {
    #[cfg(unix)]
    {
        let mut term = signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("termination signal");
        tokio::select! {_=signal::ctrl_c()=>(),_=term.recv()=>()}
    }
    #[cfg(not(unix))]
    let _ = signal::ctrl_c().await;
}
pub fn start_changes(db: &Databases) {
    if !env_or("MONGODB_REPLICA_SET", "").is_empty() {
        db.changes.start(db.real.clone());
        if !db.shared {
            db.demo_changes.start(db.demo.clone())
        }
    }
}

pub fn health_routes(db: Databases) -> Router {
    Router::new().route("/health", get(health)).with_state(db)
}

pub fn application(routes: Router, default_apk: i32) -> Router {
    routes
        .fallback(|| async { StatusCode::UNAUTHORIZED })
        .layer(middleware::from_fn_with_state(
            Arc::new(Mutex::new(Builds::new(default_apk))),
            response_headers,
        ))
}

pub async fn run(db: Databases, routes: Router, default_apk: i32) -> Result<(), Error> {
    let listener =
        TcpListener::bind(("0.0.0.0", env_or("SERVER_PORT", "8080").parse::<u16>()?)).await?;
    start_changes(&db);
    let publisher = crate::common::runtime::Publisher::start(db.clone())?;
    let app = application(health_routes(db).merge(routes), default_apk);
    eprintln!(
        "Server listening on {} with {} Tokio workers",
        listener.local_addr()?,
        tokio::runtime::Handle::current().metrics().num_workers()
    );
    let result = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await;
    if let Some(status) = publisher {
        status.close().await
    }
    Ok(result?)
}
