pub struct Stats {
    pub enabled: bool,
    pub stream_key: String,
    pub max_batch_size: i32,
    pub stream_retention_days: i32,
}
impl Default for Stats {
    fn default() -> Self {
        Self {
            enabled: true,
            stream_key: "admin:telemetry".into(),
            max_batch_size: 500,
            stream_retention_days: 30,
        }
    }
}
impl Stats {
    pub fn telemetry_settings() -> &'static Self {
        use std::{env::var, sync::OnceLock};
        static SETTINGS: OnceLock<Stats> = OnceLock::new();
        SETTINGS.get_or_init(|| {
            let mut s = Stats::default();
            if let Ok(v) = var("ADMIN_STATS_ENABLED") {
                s.enabled = !v.eq_ignore_ascii_case("false") && v != "0"
            }
            if let Ok(n) = var("ADMIN_STATS_STREAM_RETENTION_DAYS")
                .unwrap_or_default()
                .parse()
            {
                s.stream_retention_days = n
            }
            if let Ok(n) = var("ADMIN_STATS_MAX_BATCH_SIZE")
                .unwrap_or_default()
                .parse()
            {
                s.max_batch_size = n
            }
            if let Ok(key) = var("ADMIN_STATS_STREAM_KEY") {
                s.stream_key = key
            }
            s.normalize()
        })
    }
    pub fn key(&self, demo: bool, group: Option<&str>) -> String {
        if !demo && group.is_none() {
            return self.stream_key.clone();
        }
        format!(
            "{}:{}:{}",
            self.stream_key,
            if demo { "DEMO" } else { "REAL" },
            group.unwrap_or("default")
        )
    }
    pub fn normalize(mut self) -> Self {
        self.stream_key = match self.stream_key.trim() {
            "" => Self::default().stream_key,
            s => s.into(),
        };
        self.max_batch_size = self.max_batch_size.max(1);
        self.stream_retention_days = self.stream_retention_days.max(1);
        self
    }
}
