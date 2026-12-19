use std::{
    collections::HashMap,
    env, fs,
    time::{Duration, Instant},
};

pub struct Builds {
    file: String,
    defaults: HashMap<String, i32>,
    published: HashMap<String, i32>,
    checked: Option<Instant>,
}

impl Builds {
    pub fn new(apk: i32) -> Self {
        let defaults = ["apk", "play", "huawei", "ios"]
            .into_iter()
            .map(|channel| {
                let key = format!("MOBILE_{}_BUILD", channel.to_ascii_uppercase());
                let default = if channel == "apk" { apk } else { 0 };
                (
                    channel.to_owned(),
                    env::var(key)
                        .ok()
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(default),
                )
            })
            .collect();
        Self {
            defaults,
            checked: None,
            published: HashMap::new(),
            file: env::var("MOBILE_BUILD_FILE")
                .unwrap_or_else(|_| "/etc/myscoutee/update/mobile-builds.properties".to_owned()),
        }
    }

    pub fn advertise(&mut self, agent: &str) -> Option<String> {
        let mut parts = agent.rsplit(' ');
        let build = parts.next()?.strip_prefix("MyScouteeBuild/")?;
        let platform = parts.next()?.strip_prefix("MyScouteeMobile/")?;
        let (channel, number) = build.split_once('/')?;
        if !matches!(platform, "Android" | "iOS")
            || (platform == "iOS") != (channel == "ios")
            || number.starts_with('0')
            || number.len() > 10
            || !number.bytes().all(|n| n.is_ascii_digit())
        {
            return None;
        }
        let installed = number.parse::<i64>().ok()?;
        let default = self.defaults.get(channel)?;
        if self
            .checked
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(5))
        {
            self.checked = Some(Instant::now());
            self.published = fs::read_to_string(&self.file)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| line.split_once('='))
                .map(|(key, value)| {
                    (
                        key.trim().to_owned(),
                        value.trim_start().parse().unwrap_or(0),
                    )
                })
                .collect();
        }
        let latest = self.published.get(channel).unwrap_or(default);
        (i64::from(*latest) > installed).then(|| format!("{channel}/{latest}"))
    }
}
