use crate::{
    common::bootstrap::{Error, env_or},
    domain::platform::UpdateConfig,
};
use std::time::Duration;

fn duration(key: &str, fallback: &str) -> Result<Duration, Error> {
    let value = env_or(key, fallback);
    let (n, ms) = if let Some(n) = value.strip_suffix("ms") {
        (n, 1)
    } else if let Some(n) = value.strip_suffix('s') {
        (n, 1000)
    } else if let Some(n) = value.strip_suffix('m') {
        (n, 60000)
    } else if let Some(n) = value.strip_suffix('h') {
        (n, 3600000)
    } else {
        (value.as_str(), 1)
    };
    Ok(Duration::from_millis(
        n.parse::<u64>()?
            .checked_mul(ms)
            .filter(|n| *n > 0)
            .ok_or("invalid update timeout")?,
    ))
}

pub fn update_properties(product: &str) -> Result<UpdateConfig, Error> {
    let defaults = UpdateConfig::default();
    let enabled = |k| env_or(k, "false").eq_ignore_ascii_case("true");
    Ok(UpdateConfig {
        package_name: product.to_owned(),
        software_version: env_or("MYSCOUTEE_VERSION", &defaults.software_version),
        github_repository: env_or(
            "OPERATOR_UPDATE_GITHUB_REPOSITORY",
            &format!("fssrepository/{product}"),
        ),
        state_dir: env_or(
            "OPERATOR_UPDATE_STATE_DIR",
            &format!("/var/lib/{product}/update"),
        )
        .into(),
        release_public_key_path: env_or(
            "OPERATOR_UPDATE_RELEASE_PUBLIC_KEY_PATH",
            &format!("/etc/{product}/update/release-public-key.pem"),
        )
        .into(),
        tls_ca: std::env::var("OPERATOR_UPDATE_TLS_CA_CERTIFICATE")
            .ok()
            .filter(|v| !v.is_empty())
            .map(Into::into),
        release_api_origin: env_or(
            "OPERATOR_UPDATE_RELEASE_API_ORIGIN",
            &defaults.release_api_origin,
        ),
        release_download_origin: env_or(
            "OPERATOR_UPDATE_RELEASE_DOWNLOAD_ORIGIN",
            &defaults.release_download_origin,
        ),
        enabled: enabled("OPERATOR_UPDATE_ENABLED"),
        monitor_enabled: enabled("OPERATOR_UPDATE_MONITOR_ENABLED"),
        include_prereleases: enabled("OPERATOR_UPDATE_INCLUDE_PRERELEASES"),
        max_artifact_bytes: env_or(
            "OPERATOR_UPDATE_MAX_ARTIFACT_BYTES",
            &defaults.max_artifact_bytes.to_string(),
        )
        .parse()?,
        staging_safety_reserve_bytes: env_or(
            "OPERATOR_UPDATE_STAGING_SAFETY_RESERVE_BYTES",
            &defaults.staging_safety_reserve_bytes.to_string(),
        )
        .parse()?,
        connect_timeout: duration("OPERATOR_UPDATE_DOWNLOAD_CONNECT_TIMEOUT", "10s")?,
        download_timeout: duration("OPERATOR_UPDATE_DOWNLOAD_TIMEOUT", "30m")?,
    })
}
