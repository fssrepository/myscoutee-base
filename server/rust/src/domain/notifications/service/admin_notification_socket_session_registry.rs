use super::notification_rule_registry::NotificationRuleRegistry;
use crate::domain::notifications::NotificationRuleConfig;
use serde_json::json;
use std::sync::Arc;
use tokio::sync::broadcast;

pub struct AdminNotificationSession {
    group: Option<String>,
    incoming: broadcast::Receiver<Arc<NotificationRuleConfig>>,
}

impl AdminNotificationSession {
    pub fn subscribe(registry: &NotificationRuleRegistry, group: Option<String>) -> Self {
        Self {
            group,
            incoming: registry.subscribe(),
        }
    }

    pub async fn next(&mut self) -> Option<String> {
        loop {
            let rule = self.incoming.recv().await.ok()?;
            if rule.base_group_id != self.group {
                continue;
            }
            let state = rule.run_state.as_ref().cloned().unwrap_or_default();
            return Some(json!({"type":"rule-runtime","ruleKey":rule.rule_key.trim(),"runState":state,"runHistory":rule.run_history,
 "updatedDate":rule.updated_date.trim(),"updatedUser":rule.updated_user.trim()}).to_string());
        }
    }
}
