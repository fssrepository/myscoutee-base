use super::eligibility::{Point, gated, partitions};
use crate::domain::{
    access::access_control,
    accounts::{Accounts, Principal, profile_strings, query},
};
use axum::http::{StatusCode, Uri};
use mongodb::bson::{Bson, Document, doc};

pub(super) fn stored_partition(u: &Document, key: &str) -> Option<String> {
    if !key.is_empty() {
        return Some(key.to_owned());
    }
    if let Ok(v) = u.get_str("partitionKey")
        && !v.trim().is_empty()
    {
        return Some(v.trim().to_owned());
    }
    profile_strings(u, "images")
        .iter()
        .any(|img| img.contains("randomuser.me/"))
        .then(|| "country:hu".to_owned())
}
pub(super) async fn loaded_location(
    uri: &Uri,
    a: &Accounts<'_>,
    p: &mut Principal,
    optional: bool,
) -> Result<(), StatusCode> {
    let latitude = query(uri, "latitude").unwrap_or_default();
    let longitude = query(uri, "longitude").unwrap_or_default();
    if latitude.is_empty() && longitude.is_empty() {
        return Ok(());
    }
    let bad = StatusCode::BAD_REQUEST;
    let storage = StatusCode::SERVICE_UNAVAILABLE;
    let lat = latitude.parse::<f64>().map_err(|_| bad)?;
    let lon = longitude.parse::<f64>().map_err(|_| bad)?;
    let point = Point::new(lat, lon).ok_or(bad)?;
    let u = p.user.as_mut().ok_or(StatusCode::NOT_FOUND)?;
    let id = u.get_str("userId").map_err(|_| StatusCode::NOT_FOUND)?;
    if !optional
        && !access_control::allows(a.db(), "user.profile.edit", id, id, id, &[])
            .await
            .map_err(|_| storage)?
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let mut parent = match u.get_str("accountUserId") {
        Ok(acc) if !acc.is_empty() => Some(a.find_user(acc).await?.ok_or(StatusCode::NOT_FOUND)?),
        _ => None,
    };
    let key = partitions(a.db(), &[point])
        .await
        .map_err(|_| storage)?
        .remove(&point)
        .unwrap_or_default();
    // Keep the existing location when an unsupported pending sample is discarded.
    if gated() && key.is_empty() {
        if parent
            .as_ref()
            .unwrap_or(u)
            .get_document("locationCoordinates")
            .is_ok()
        {
            return Ok(());
        }
        return Err(StatusCode::FORBIDDEN);
    }
    for target in parent.iter_mut().chain(std::iter::once(u)) {
        let position = doc! {"latitude":lat,"longitude":lon};
        let partition = stored_partition(target, &key);
        a.db()
            .collection::<Document>("users")
            .update_one(
                doc! {"userId":target.get_str("userId").map_err(|_|StatusCode::NOT_FOUND)?},
                doc! {"$set":{"locationCoordinates":&position,"partitionKey":&partition}},
            )
            .await
            .map_err(|_| storage)?;
        target.insert("locationCoordinates", position);
        target.insert(
            "partitionKey",
            partition.map(Bson::String).unwrap_or(Bson::Null),
        );
    }
    Ok(())
}
