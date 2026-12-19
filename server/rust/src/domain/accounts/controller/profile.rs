use super::{
    account_location::stored_partition,
    auth::Authenticated,
    eligibility::{Point, gated, partitions},
};
use crate::domain::{
    accounts::{AccountLogin, profile_state},
    notifications::service::adjust_pending_count,
};
use axum::{
    Json, Router,
    extract::rejection::JsonRejection,
    http::{StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::post,
};
use mongodb::{
    bson::{Bson, Document, doc},
    error::{ErrorKind, WriteFailure},
    options::ReturnDocument,
};
use serde_json::Value;
use std::sync::Arc;
const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const BAD: StatusCode = StatusCode::BAD_REQUEST;

pub async fn prepare(a: &Authenticated, input: &Value) -> Result<Document, StatusCode> {
    let id = input["id"].as_str().unwrap_or_default().trim();
    a.require_edit(id).await?;
    let u = a.principal.user.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let mut fields = profile_state(u, input);
    for key in ["name", "city", "initials", "gender", "headline", "about"] {
        if input[key].is_null() && matches!(key, "headline" | "about") {
            continue;
        }
        fields.insert(key, input[key].as_str().unwrap_or_default());
    }
    let images: Vec<_> = input["images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    fields.insert("images", images);
    fields.insert(
        "operator",
        u.get_bool("operator").unwrap_or_default() || a.principal.operator,
    );
    let email = a.principal.actor.email.trim().to_lowercase();
    if u.get_str("workspaceGroupId").unwrap_or_default().is_empty() && !email.is_empty() {
        if a.db
            .collection::<Document>("users")
            .find_one(doc! {"email":&email,"userId":{"$ne":id}})
            .projection(doc! {"_id":1})
            .await
            .map_err(|_| STORAGE)?
            .is_some()
        {
            return Err(StatusCode::CONFLICT);
        }
        fields.insert("email", email);
    }
    fields.insert("locationCoordinates", Bson::Null);
    let mut key = String::new();
    if !input["locationCoordinates"].is_null() {
        let d = &input["locationCoordinates"];
        let lat = d["latitude"].as_f64().ok_or(BAD)?;
        let lon = d["longitude"].as_f64().ok_or(BAD)?;
        let point = Point::new(lat, lon).ok_or(BAD)?;
        key = partitions(&a.db, &[point])
            .await
            .map_err(|_| STORAGE)?
            .remove(&point)
            .unwrap_or_default();
        let retained = u
            .get_document("locationCoordinates")
            .is_ok_and(|d| d.get_f64("latitude") == Ok(lat) && d.get_f64("longitude") == Ok(lon))
            && u.get_str("partitionKey")
                .is_ok_and(|s| !s.trim().is_empty());
        if gated() && key.is_empty() && !retained {
            return Err(StatusCode::FORBIDDEN);
        }
        fields.insert("locationCoordinates", doc! {"latitude":lat,"longitude":lon});
    }
    fields.insert(
        "partitionKey",
        stored_partition(u, &key)
            .map(Bson::String)
            .unwrap_or(Bson::Null),
    );
    Ok(fields)
}

// Never replace unrelated credentials, counters, or device data on a profile edit.
pub async fn commit(
    a: &mut Authenticated,
    fields: Document,
    group: Option<&str>,
) -> Result<Value, StatusCode> {
    let id = a.selected_id().ok_or(StatusCode::FORBIDDEN)?;
    let was = a
        .principal
        .user
        .as_ref()
        .and_then(|u| u.get_bool("accountPurgePendingCounterTracked").ok())
        .unwrap_or_default();
    let saved =
        a.db.collection::<Document>("users")
            .find_one_and_update(doc! {"userId":id}, doc! {"$set":fields})
            .return_document(ReturnDocument::After)
            .await
            .map_err(|e| match &*e.kind {
                ErrorKind::Write(WriteFailure::WriteError(err)) if err.code == 11000 => {
                    StatusCode::CONFLICT
                }
                ErrorKind::Command(err) if err.code == 11000 => StatusCode::CONFLICT,
                _ => STORAGE,
            })?
            .ok_or(StatusCode::NOT_FOUND)?;
    let now = saved
        .get_bool("accountPurgePendingCounterTracked")
        .unwrap_or_default();
    if was != now {
        adjust_pending_count(
            &a.db,
            group,
            "account-purge",
            if now { 1 } else { -1 },
            "admin.jobs.table.affected",
        )
        .await
        .map_err(|_| STORAGE)?
    }
    a.principal.admin = false;
    a.principal.operator = saved.get_bool("operator").unwrap_or_default();
    a.principal.user = Some(saved);
    let mut result = a.principal.profile("").ok_or(StatusCode::NOT_FOUND)?;
    if let Some(obj) = result.as_object_mut() {
        obj.remove("counterOverrides");
    }
    Ok(result)
}
async fn save(
    mut a: Authenticated,
    uri: Uri,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Response, StatusCode> {
    let value = body.map_err(|_| BAD)?.0;
    let input = if uri.path() == "/auth/me/profile-ext" {
        &value["profile"]
    } else {
        &value
    };
    if input["id"].as_str().is_none_or(|id| id.trim().is_empty()) {
        return Ok(StatusCode::OK.into_response());
    }
    let fields = prepare(&a, input).await?;
    let result = commit(&mut a, fields, None).await?;
    record_update(&a, None, "profile.updated", None).await;
    Ok(Json(result).into_response())
}
pub fn routes(login: Arc<AccountLogin>) -> Router {
    Router::new()
        .route("/auth/me/profile", post(save))
        .route("/auth/me/profile-ext", post(save))
        .with_state(login)
}

pub async fn record_update(
    a: &Authenticated,
    group: Option<&str>,
    key: &str,
    completion: Option<i64>,
) {
    use crate::domain::administration::{AdminTelemetryEvent, service::admin_telemetry};
    let Some(id) = a.selected_id() else { return };
    let mut event = AdminTelemetryEvent {
        event_key: key.into(),
        domain: "profiles".into(),
        entity_id: id.into(),
        actor_user_id: id.into(),
        ..Default::default()
    };
    if let Some(percent) = completion {
        event.tags.insert(
            "profileFillPercent".into(),
            percent.clamp(0, 100).to_string(),
        );
    }
    admin_telemetry::record(&a.redis, a.demo, group, event).await
}
