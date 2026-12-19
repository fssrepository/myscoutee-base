use crate::common::iso;
use crate::common::name_uuid;
use mongodb::bson::{Document, doc, oid::ObjectId};
use uuid::Uuid;
pub(super) fn stable_id(email: &str) -> String {
    name_uuid(&email.trim().to_lowercase())
}
pub(super) fn initials(value: &str) -> String {
    let local = value.split('@').next().unwrap_or_default();
    let mut words = local
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty());
    match (words.next(), words.next()) {
        (Some(a), Some(b)) => format!("{}{}", &a[..1], &b[..1]).to_ascii_uppercase(),
        (Some(a), _) => a[..a.len().min(2)].to_ascii_uppercase(),
        _ => "U".into(),
    }
}
pub(super) fn new_account(id: &str, email: &str, name: &str, operator: bool) -> Document {
    fn zeros(names: &str) -> Document {
        names
            .split_whitespace()
            .map(|k| (k.into(), 0.into()))
            .collect()
    }
    let mut activities = zeros(
        "game chats invitations events hosting cars accommodation supplies tickets contacts feedback adminJobs adminMetrics notifications",
    );
    let mut chat =
        zeros("all event subEvent group service appSupport groupSupport contacts campaign cases");
    chat.insert(
        "supportCases",
        zeros("pending warned picked solved blocked all"),
    );
    activities.insert("chat", chat);
    activities.insert(
        "event",
        zeros("all active pending invitations hosting drafts trash watchlist"),
    );
    activities.insert(
        "asset",
        zeros(
            "cars accommodation supplies tickets carsPending accommodationPending suppliesPending",
        ),
    );
    activities.insert(
        "feedbackCounts",
        zeros("ownEvents pending feedbacked removed"),
    );
    let mut user = doc! {"_id":ObjectId::new(),"syncKey":Uuid::new_v4().to_string(),"userId":id,"email":email,"name":name,"initials":initials(if name.is_empty(){email}else{name}),"gender":"","status":"A","completion":0,"profileFormVersion":0,"operator":operator,"activities":activities};
    if operator {
        if name.is_empty() {
            user.insert("name", "Operator");
        }
        user.insert("profileStatus", "public");
        user.insert("statusText", "Operator workspace");
        user.insert("hostTier", "Operator");
    } else {
        user.insert("profileStatus", "onboarding");
        user.insert("deletedAtIso", iso(time::OffsetDateTime::now_utc()));
    }
    user
}
