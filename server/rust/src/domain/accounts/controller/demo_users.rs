use super::eligibility::{self as location, Point};
use crate::common::bootstrap::Databases;
use axum::{
    Json, Router,
    extract::{Query, State},
    http::StatusCode,
    routing::get,
};
use futures_util::future::BoxFuture;
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
    options::{Collation, CollationStrength},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub type Profiles = HashSet<(String, String)>;
pub type Groups = HashMap<String, Vec<String>>;
pub type Memberships = fn(Database, Profiles) -> BoxFuture<'static, mongodb::error::Result<Groups>>;

fn field<'a>(row: &'a Document, key: &str) -> &'a str {
    row.get_str(key).unwrap_or_default()
}
fn avatar(row: &Document) -> String {
    let url = row
        .get_array("images")
        .into_iter()
        .flatten()
        .filter_map(Bson::as_str)
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    match url.strip_suffix("/large.webp") {
        Some(base) => format!("{base}/small.webp"),
        None => url.into(),
    }
}
fn selectable(row: &Document, role: &str) -> bool {
    let id = field(row, "userId").trim();
    if id.is_empty()
        || field(row, "profileStatus").trim() == "onboarding"
        || (field(row, "name").trim().is_empty()
            && matches!(row.get("age"), None | Some(Bson::Null))
            && row.get_document("locationCoordinates").is_err()
            && avatar(row).is_empty())
    {
        return false;
    }
    let admin = id.starts_with("admin-demo-")
        || field(row, "hostTier").trim().eq_ignore_ascii_case("admin");
    let operator = row.get_bool("operator").unwrap_or_default();
    match role {
        "admin" => admin,
        "operator" => operator,
        _ => !admin && !operator,
    }
}

fn coordinates(row: &Document) -> (Value, Option<Point>) {
    let Ok(location) = row.get_document("locationCoordinates") else {
        return (Value::Null, None);
    };
    let number = |key| {
        location.get(key).and_then(|v| match v {
            Bson::Double(n) => Some(*n),
            Bson::Int32(n) => Some(*n as f64),
            Bson::Int64(n) => Some(*n as f64),
            _ => None,
        })
    };
    let lat = number("latitude");
    let lon = number("longitude");
    (
        json!({"latitude":lat,"longitude":lon}),
        lat.zip(lon).and_then(|(a, b)| Point::new(a, b)),
    )
}

async fn list(
    db: &Database,
    memberships: Option<Memberships>,
    role: &str,
    limit: usize,
) -> mongodb::error::Result<Vec<Value>> {
    let projection = doc! {"_id":0,"userId":1,"workspaceGroupId":1,"accountUserId":1,"name":1,"age":1,"city":1,"initials":1,"images":1,
    "gender":1,"statusText":1,"completion":1,"profileFormVersion":1,"status":1,"profileStatus":1,"deletedAtIso":1,"hostTier":1,"operator":1,"locationCoordinates":1};
    let mut cursor = db
        .collection::<Document>("users")
        .find(doc! {})
        .projection(projection)
        .sort(doc! {"name":1,"userId":1})
        .collation(
            Collation::builder()
                .locale("en".to_string())
                .strength(CollationStrength::Secondary)
                .build(),
        )
        .await?;
    let mut profiles = Profiles::new();
    let mut users = Vec::new();
    let mut points = Vec::new();
    let mut seen = HashSet::new();
    let gate = location::gated();
    while (memberships.is_some() || users.len() < limit) && cursor.advance().await? {
        // Workspace profiles can follow the last selected user in name order.
        // Only their two identifiers are needed to check membership.
        let raw = cursor.current();
        if let Ok(workspace) = raw.get_str("workspaceGroupId") {
            if memberships.is_some() {
                let account = raw.get_str("accountUserId").unwrap_or_default();
                profiles.insert((workspace.to_owned(), account.to_owned()));
            }
            continue;
        }
        if users.len() >= limit {
            continue;
        }
        let row = cursor.deserialize_current()?;
        if !selectable(&row, role) {
            continue;
        }
        let (coords, point) = coordinates(&row);
        if let Some(p) = point.filter(|p| role == "member" && gate && seen.insert(*p)) {
            points.push(p);
        }
        users.push((row, coords, point));
    }
    let groups = match memberships {
        Some(load) => load(db.clone(), profiles).await?,
        None => Groups::new(),
    };
    let partitions = location::partitions(db, &points).await?;
    let mut result = Vec::with_capacity(users.len());
    for (row, coords, point) in users {
        let required = role == "member"
            && point.is_none_or(|p| gate && partitions.get(&p).is_none_or(|s| s.trim().is_empty()));
        let raw = |key| field(&row, key);
        let text = |key| {
            if memberships.is_some() {
                raw(key)
            } else {
                raw(key).trim()
            }
        };
        let count = |key| row.get_i32(key).unwrap_or_default().max(0);
        let gender = match (memberships.is_some(), raw("gender").trim()) {
            (true, g) if g.eq_ignore_ascii_case("man") => "man",
            (true, _) => "woman",
            (false, g) => g,
        };
        let mut item = json!({"id":raw("userId").trim(),"locationCoordinates":coords,"locationRequired":required,"name":text("name"),
          "city":text("city"),"initials":text("initials"),"avatarUrl":avatar(&row),"gender":gender,"statusText":text("statusText"),
          "completion":count("completion"),"profileFormVersion":count("profileFormVersion"),"status":raw("status").trim(),
          "profileStatus":raw("profileStatus").trim(),"deletedAtIso":text("deletedAtIso")});
        if memberships.is_some() {
            let mut types = vec!["dating".to_owned()];
            if let Some(extra) = groups.get(raw("userId")) {
                types.extend_from_slice(extra);
            }
            item["baseGroupTypes"] = json!(types);
        }
        result.push(item);
    }
    Ok(result)
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListRequest {
    limit: String,
    role: String,
}

async fn demo(
    State((db, memberships)): State<(Database, Option<Memberships>)>,
    Query(q): Query<ListRequest>,
) -> Result<Json<Vec<Value>>, StatusCode> {
    let limit = if q.limit.is_empty() {
        usize::MAX
    } else {
        q.limit
            .parse::<i32>()
            .map_err(|_| StatusCode::BAD_REQUEST)?
            .clamp(1, 500) as usize
    };
    let role = match q.role.trim().to_ascii_lowercase().as_str() {
        "admin" => "admin",
        "operator" => "operator",
        _ => "member",
    };
    list(&db, memberships, role, limit)
        .await
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

pub fn routes(
    db: &Databases,
    memberships: Option<Memberships>,
    labels: [crate::domain::localization::Cache; 2],
) -> Router {
    Router::new()
        .route("/auth/eligibility", get(location::eligibility))
        .with_state((db.clone(), labels))
        .merge(
            Router::new()
                .route("/auth/demo-users", get(demo))
                .with_state((db.demo.clone(), memberships)),
        )
}
