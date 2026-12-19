use super::notification_rule_registry::NotificationRuleRegistry;
use crate::common::bootstrap::Databases;
use std::sync::Arc;

pub fn scheduled_jobs(db: &Databases, clear_retry: bool) -> Vec<Arc<NotificationRuleRegistry>> {
    let mut registries = vec![NotificationRuleRegistry::watch(
        db.real.clone(),
        &db.changes,
        db.redis.clone(),
        false,
        clear_retry,
    )];
    if !db.shared {
        registries.push(NotificationRuleRegistry::watch(
            db.demo.clone(),
            &db.demo_changes,
            db.redis.clone(),
            true,
            clear_retry,
        ))
    }
    registries
}
