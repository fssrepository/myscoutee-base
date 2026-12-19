use std::time::Duration;
pub trait NotificationPolicy {
    fn notification_window_start_hour(&self, fallback: i32) -> i32;
    fn notification_window_end_hour(&self, fallback: i32) -> i32;
    fn notification_max_workers(&self, fallback: i32) -> i32;
    fn notification_max_retries(&self, fallback: i32) -> i32;
    fn notification_collapse_window_seconds(&self, fallback: i32) -> i32;
    fn notification_topic_threshold(&self, fallback: i32) -> i32;
    fn notification_multicast_threshold(&self, fallback: i32) -> i32;
    fn notification_initial_backoff(&self, fallback: Duration) -> Duration;
    fn notification_outbox_poll_delay_ms(&self, fallback: i64) -> i64;
}
