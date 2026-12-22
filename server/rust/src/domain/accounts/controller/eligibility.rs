use crate::{
    common::bootstrap::{Databases, env_or, header, is_demo},
    domain::localization::Cache,
};
use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
};
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{Document, doc},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub(super) struct Point(u64, u64);
impl Point {
    pub(super) fn new(lat: f64, lon: f64) -> Option<Self> {
        (lat.abs() <= 90.0 && lon.abs() <= 180.0).then(|| Self(lat.to_bits(), lon.to_bits()))
    }
}

pub(super) fn gated() -> bool {
    !env_or("AUTH_REGION_SECURITY_ENABLED", "true").eq_ignore_ascii_case("false")
}

// One indexed spatial lookup per distinct point, at most 128 per aggregate.
pub(super) async fn partitions(
    db: &Database,
    points: &[Point],
) -> mongodb::error::Result<HashMap<Point, String>> {
    let mut result = HashMap::new();
    for batch in points.chunks(128) {
        let mut pipeline = Vec::new();
        for (i, p) in batch.iter().enumerate() {
            let branch = vec![
                doc! {"$match":{"geometry":{"$geoIntersects":{"$geometry":{"type":"Point","coordinates":[f64::from_bits(p.1),f64::from_bits(p.0)]}}}}},
                doc! {"$sort":{"specificity":-1}},
                doc! {"$limit":1},
                doc! {"$project":{"_id":0,"partitionKey":1,"index":{"$literal":i as i32}}},
            ];
            if i == 0 {
                pipeline = branch;
            } else {
                pipeline.push(doc! {"$unionWith":{"coll":"countryPartitions","pipeline":branch}});
            }
        }
        let mut rows = db
            .collection::<Document>("countryPartitions")
            .aggregate(pipeline)
            .await?;
        while let Some(row) = rows.try_next().await? {
            if let (Ok(index), Ok(key)) = (row.get_i32("index"), row.get_str("partitionKey")) {
                result.insert(batch[index as usize], key.to_owned());
            }
        }
    }
    Ok(result)
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Request {
    latitude: String,
    longitude: String,
    session_kind: String,
}

pub(super) async fn eligibility(
    State((db, labels)): State<(Databases, [Cache; 2])>,
    headers: HeaderMap,
    Query(q): Query<Request>,
) -> Result<Json<Value>, StatusCode> {
    let coords = if q.latitude.is_empty() && q.longitude.is_empty() {
        None
    } else {
        let lat = q.latitude.parse().map_err(|_| StatusCode::BAD_REQUEST)?;
        let lon = q.longitude.parse().map_err(|_| StatusCode::BAD_REQUEST)?;
        Some(Point::new(lat, lon).ok_or(StatusCode::BAD_REQUEST)?)
    };
    availability(
        db.select(&headers, &q.session_kind),
        coords,
        coords.is_none(),
        &labels[usize::from(is_demo(&headers, &q.session_kind))],
        header(&headers, "accept-language"),
    )
    .await
    .map(Json)
}

pub async fn location_eligibility(
    db: &Database,
    lat: f64,
    lon: f64,
    labels: &Cache,
    accept: &str,
) -> Result<Value, StatusCode> {
    availability(db, Point::new(lat, lon), false, labels, accept).await
}
async fn availability(
    db: &Database,
    coords: Option<Point>,
    missing: bool,
    labels: &Cache,
    accept: &str,
) -> Result<Value, StatusCode> {
    let gate = gated();
    let mut key = None;
    if let Some(point) = coords.filter(|_| gate) {
        key = partitions(db, &[point])
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .remove(&point)
            .filter(|v| !v.trim().is_empty());
    }
    let messages = if gate && !missing && key.is_none() {
        Some(labels.messages(accept).await.snapshot())
    } else {
        None
    };
    let message = messages
        .as_ref()
        .and_then(|m| m.request_message(accept, "account.login.region.unavailable"));
    Ok(
        json!({"eligible":!gate||key.is_some(),"securityGateEnabled":gate,"partitionKey":key,"message":message,"locationRequired":gate&&missing}),
    )
}
