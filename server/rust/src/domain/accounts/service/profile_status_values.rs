use super::profile_status;
use crate::common::iso;
use mongodb::bson::{Document, doc};
use serde_json::Value;
use time::OffsetDateTime;

pub fn profile_state(u: &Document, req: &Value) -> Document {
    let next = req["profileStatus"].as_str().unwrap_or_default().trim();
    let code = u.get_str("status").unwrap_or_default().trim();
    let mut previous = u
        .get_str("previousProfileStatus")
        .unwrap_or_default()
        .trim();
    if next == "deleted" {
        previous = req["previousProfileStatus"]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                profile_status(code, u.get_str("profileStatus").unwrap_or_default().trim())
            });
    } else if code == "D" {
        previous = ""
    }
    let code = match next {
        "deleted" => "D",
        "blocked" => "B",
        "public" | "onboarding" => "A",
        "inactive" => "I",
        "friends only" => "F",
        "host only" => "H",
        _ if !code.is_empty() => code,
        _ => "A",
    };
    let status = profile_status(code, next);
    let mut deleted = None;
    if matches!(status, "deleted" | "onboarding") {
        deleted = [req["deletedAtIso"].as_str(), u.get_str("deletedAtIso").ok()]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|s| !s.is_empty())
            .map(str::to_owned);
        if deleted.is_none() && status == "onboarding" {
            deleted = Some(iso(OffsetDateTime::now_utc()))
        }
    }
    doc! {"status":code,"profileStatus":status,"previousProfileStatus":previous,"accountPurgePendingCounterTracked":deleted.is_some(),"deletedAtIso":deleted}
}
