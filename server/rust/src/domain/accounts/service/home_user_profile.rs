use super::{Principal, identity::initials};
use mongodb::bson::{Bson, Document};
use serde_json::{Value, json};

pub fn profile_status<'a>(status: &str, fallback: &'a str) -> &'a str {
    if matches!(fallback, "blocked" | "onboarding") {
        return fallback;
    }
    match status {
        "D" => "deleted",
        "B" => "blocked",
        "I" => "inactive",
        "F" => "friends only",
        "H" => "host only",
        "A" => "public",
        _ if !fallback.is_empty() => fallback,
        _ => "public",
    }
}
pub fn profile_strings(u: &Document, key: &str) -> Vec<String> {
    u.get_array(key)
        .into_iter()
        .flatten()
        .filter_map(Bson::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}
pub fn count(d: &Document, key: &str) -> i64 {
    match d.get(key) {
        Some(Bson::Int32(v)) => i64::from(*v),
        Some(Bson::Int64(v)) => *v,
        Some(Bson::Double(v)) => *v as i64,
        _ => 0,
    }
    .clamp(0, i32::MAX as i64)
}
pub fn counters(d: &Document, keys: &str) -> Value {
    Value::Object(
        keys.split_whitespace()
            .map(|k| (k.into(), count(d, k).into()))
            .collect(),
    )
}
pub fn menu_counters(u: &Document) -> Value {
    let empty = Document::new();
    let a = u.get_document("activities").unwrap_or(&empty);
    let chat = a.get_document("chat").unwrap_or(&empty);
    let mut out = counters(a, "chats notifications");
    out["chat"] = counters(chat, "all appSupport contacts");
    out["chat"]["supportCases"] = counters(
        chat.get_document("supportCases").unwrap_or(&empty),
        "pending warned picked solved blocked all",
    );
    out
}
impl Principal {
    // Construct the response field by field. The account document also contains
    // private identity, device and moderation data.
    pub fn profile(&self, requested: &str) -> Option<Value> {
        let temp;
        let u = if let Some(row) = &self.user {
            row
        } else {
            if (!self.admin && !self.operator)
                || self.actor.user_id.is_empty()
                || !requested.trim().is_empty()
            {
                return None;
            }
            let name = if self.admin {
                let local = self.actor.email.split('@').next().unwrap_or_default();
                let text = local
                    .split(|c: char| !c.is_ascii_alphanumeric())
                    .filter(|w| !w.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                if text.is_empty() {
                    "Admin".to_string()
                } else {
                    text
                }
            } else {
                "Operator".into()
            };
            temp = mongodb::bson::doc! {"userId":&self.actor.user_id,"initials":initials(&name),"name":name,"gender":"man"};
            &temp
        };
        Some(Self::profile_fields(u, self.admin, self.operator))
    }

    pub fn profile_fields(u: &Document, admin: bool, operator: bool) -> Value {
        let text = |key: &str| u.get_str(key).unwrap_or_default().trim();
        let point = u
            .get_document("locationCoordinates")
            .ok()
            .map(|v| json!({"latitude":v.get("latitude"),"longitude":v.get("longitude")}));
        let muted = u
            .get_document("notificationPreferences")
            .and_then(|n| n.get_bool("muted"))
            .unwrap_or_default();
        let activities = menu_counters(u);
        let mut result = json!({"id":text("userId"),"admin":admin,"operator":operator,"completion":count(u,"completion"),"interfaceMode":if text("interfaceMode")=="advanced"{"advanced"}else{"lite"},"locationCoordinates":point,"images":profile_strings(u,"images"),"profileStatus":profile_status(text("status"),text("profileStatus")),"notificationPreferences":{"muted":muted},"activities":activities,"counterOverrides":activities});
        for k in "name city initials gender partitionKey previousProfileStatus deletedAtIso headline about".split_whitespace(){result[k]=text(k).into()}
        result
    }
}

pub fn realtime_snapshot(u: &Document) -> Value {
    let point = u
        .get_document("locationCoordinates")
        .ok()
        .map(|v| json!({"latitude":v.get("latitude"),"longitude":v.get("longitude")}));
    let devices=u.get_array("devices").into_iter().flatten().filter_map(Bson::as_document)
.map(|d|json!({"deviceId":d.get("deviceId"),"notificationsEnabled":d.get_bool("notificationsEnabled").unwrap_or(false)})).collect::<Vec<_>>();
    json!({"userId":u.get_str("userId").unwrap_or("").trim(),"profileStatus":u.get_str("profileStatus").unwrap_or("").trim(),"locationCoordinates":point,"notificationDevices":devices,"serverTsIso":crate::common::util::iso(time::OffsetDateTime::now_utc())})
}
