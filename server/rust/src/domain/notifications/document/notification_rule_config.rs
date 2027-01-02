#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeliveryChannels {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub push_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_app_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub support_chat_enabled: Option<bool>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MessageTemplate {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub push_title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub push_body: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub email_template_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub email_subject: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub email_body: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub cta_path: String,
}

impl NotificationRuleConfig {
    pub const COLLECTION: &'static str = "notificationRuleConfigs";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NotificationRuleConfig {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(
        skip_serializing_if = "String::is_empty",
        deserialize_with = "crate::common::null_default"
    )]
    pub sync_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub rule_key: String,
    pub base_group_id: Option<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub label: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub category: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub description: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub action_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub trigger_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manual_run_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admin_manageable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<DeliveryChannels>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<Timing>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub schedule_slots: Vec<Option<ScheduleSlot>>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub parameters: Vec<ParameterField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<MessageTemplate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_state: Option<RunState>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub run_history: Vec<RunHistoryEntry>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_user: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_user: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ParameterField {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub label: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub label_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub group: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub group_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub value_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number_value: Option<f64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub text_value: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub unit: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub options: Vec<ParameterOption>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub strategy: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub strategy_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ParameterOption {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub value: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub label: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub label_key: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RunHistoryEntry {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub trigger: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub runner_user: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub started_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub finished_at_iso: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_millis: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub processed_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub detail: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RunState {
    #[serde(skip_serializing)]
    pub schedule_starts_at_iso: Option<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub current_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_percent: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub progress_detail: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub started_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub finished_at_iso: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_millis: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_run_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_run_status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_run_detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_run_user: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub pending_claim_started_at_iso: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_claimed_count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub pending_count_unit: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub pending_count_updated_at_iso: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ScheduleSlot {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub frequency: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_of_week: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub time: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub timezone: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub cron_expression: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub action_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Timing {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay_minutes: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interval_minutes: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interval_seconds: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interval_amount: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub interval_unit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub month: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_of_month: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub time: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub timezone: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub cron_expression: String,
}
