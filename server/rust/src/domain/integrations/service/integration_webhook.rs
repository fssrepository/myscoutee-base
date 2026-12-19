use super::{
    integration_settings::load_profile, integration_token::hash, mcp_event_catalog::*,
    mcp_events::queue_full,
};
use crate::{
    common::{bootstrap::Error, iso},
    domain::integrations::{
        IntegrationWebhookDelivery as Delivery, McpEventSubscription as Subscription, Mode,
        RoleAttention, RoleAttentionEvents, repository::queries,
    },
};
use mongodb::{
    Database,
    bson::{DateTime, doc},
    error::{ErrorKind, WriteFailure},
};
use serde_json::{Value, json};
use time::OffsetDateTime;
use uuid::Uuid;

pub struct Webhooks<'a> {
    pub db: &'a Database,
    pub product: bool,
}

impl RoleAttentionEvents for Webhooks<'_> {
    async fn enqueue_role_attention(&self, n: &RoleAttention) -> Result<(), Error> {
        let name = match n.entity_type.as_str() {
            "operator" => OPERATOR_ATTENTION,
            "app-admin" => ADMIN_ATTENTION,
            _ => return Ok(()),
        };
        let audience = EventAudience {
            product: self.product,
            ..Default::default()
        };
        if !audience.kinds(name).contains(&n.notification_type.as_str()) {
            return Ok(());
        }
        for owner in &n.recipient_user_ids {
            self.enqueue_events(
                owner,
                name,
                &n.entity_type,
                "node",
                &json!({"kind":n.notification_type}),
                Some(&n.id),
            )
            .await?;
        }
        Ok(())
    }
}

fn event_data(name: &str, id: &str, resource: &Value) -> Value {
    let mut data = json!({"resourceId":id});
    match name {
        ADMIN_ATTENTION | OPERATOR_ATTENTION => data["kind"] = resource["kind"].clone(),
        EVENT_ENCOUNTERS => {
            data["revision"] = resource["revision"].clone();
            data["total"] = resource["total"].clone();
        }
        _ => {
            for key in ["title", "status"] {
                data[key] = if let Some(value) = resource[key].as_str() {
                    String::from_utf16_lossy(&value.encode_utf16().take(1000).collect::<Vec<_>>())
                        .into()
                } else {
                    Value::Null
                };
            }
        }
    }
    data
}

impl Webhooks<'_> {
    pub async fn enqueue_events(
        &self,
        owner: &str,
        name: &str,
        kind: &str,
        id: &str,
        resource: &Value,
        key: Option<&str>,
    ) -> Result<(), Error> {
        let now = OffsetDateTime::now_utc();
        let stamp = DateTime::from_millis((now.unix_timestamp_nanos() / 1_000_000) as i64);
        let candidates = queries::subscriptions(self.db, owner, name, id, stamp).await?;
        if candidates.is_empty() {
            return Ok(());
        }
        if queue_full(self.db, owner, candidates.len() as u64).await? {
            let ids: Vec<_> = candidates.into_iter().map(|s| s.id).collect();
            self.db
                .collection::<Subscription>(Subscription::COLLECTION)
                .update_many(
                    doc! {"_id":{"$in":ids}},
                    doc! {"$set":{"truncated":true},"$inc":{"version":1}},
                )
                .await?;
            return Ok(());
        }
        let Some(profile) = load_profile(self.db, owner).await? else {
            return Ok(());
        };
        let data = event_data(name, id, resource);
        let timestamp = iso(now);
        let delete_after = DateTime::from_millis(stamp.timestamp_millis() + 7 * 86400000);
        let deliveries = self.db.collection::<Delivery>(Delivery::COLLECTION);
        for s in candidates {
            if profile.access.effective(&s.token_id, true) != Mode::Full {
                continue;
            }
            let event_id = if let Some(key) = key {
                format!(
                    "evt_{}",
                    hash(&format!("{}:{}:{}", s.id, s.generation, key))
                )
            } else {
                format!("evt_{}", Uuid::new_v4())
            };
            let payload = json!({"eventId":event_id,"name":name,"timestamp":timestamp,"data":data,"cursor":null});
            let row = Delivery {
                id: event_id,
                subscription_id: s.id,
                owner_user_id: owner.into(),
                event_type: name.into(),
                resource_type: kind.into(),
                resource_external_id: id.into(),
                protocol: "mcp-events".into(),
                subscription_generation: s.generation,
                payload_json: payload.to_string(),
                status: "PENDING".into(),
                attempt_count: Some(0),
                created_at_iso: timestamp.clone(),
                next_attempt_at_iso: timestamp.clone(),
                delete_after: Some(delete_after),
                ..Default::default()
            };
            if let Err(e) = deliveries.insert_one(row).await
                && !matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000)
            {
                return Err(e.into());
            }
        }
        Ok(())
    }
}
