use crate::{
    common::{redis::Client, util::iso},
    domain::administration::{AdminTelemetryEvent, Stats},
};
use std::time::Duration;

pub async fn record(
    client: &Client,
    demo: bool,
    group: Option<&str>,
    mut event: AdminTelemetryEvent,
) {
    let settings = Stats::telemetry_settings();
    event.event_key = event.event_key.trim().to_owned();
    if !settings.enabled || event.event_key.is_empty() {
        return;
    }
    let key = settings.key(demo, group);
    event.domain = event.domain.trim().to_owned();
    event.entity_id = event.entity_id.trim().to_owned();
    event.actor_user_id = event.actor_user_id.trim().to_owned();
    event.tags = event
        .tags
        .into_iter()
        .map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned()))
        .filter(|(k, v)| !k.is_empty() && !v.is_empty())
        .collect();
    event.tags.insert(
        "baseGroupId".to_string(),
        group.unwrap_or("global").to_owned(),
    );
    event.amount = Some(event.amount.unwrap_or(1).max(1));
    event.occurred_at_iso = iso(time::OffsetDateTime::now_utc());
    let Ok(payload) = serde_json::to_string(&event) else {
        return;
    };
    if client.append_payload(&key, &payload).await.is_err()
        || client
            .trim_by_age(
                &key,
                Duration::from_secs(settings.stream_retention_days as u64 * 86400),
            )
            .await
            .is_err()
    {
        eprintln!("Unable to enqueue admin telemetry event")
    }
}
