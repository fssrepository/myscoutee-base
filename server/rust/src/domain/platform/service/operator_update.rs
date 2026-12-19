mod staging;
use crate::{
    common::{iso, parse_exact_instant, signatures::valid_hash},
    domain::platform::{
        OperatorRollbackDto as Rollback, OperatorUpdateEventDto as Event,
        OperatorUpdateEventPageDto as EventPage, OperatorUpdateJobDto as Job,
        OperatorUpdateOverviewDto as Overview, UpdateConfig,
    },
};
use axum::http::StatusCode;
use regex::Regex;
pub use staging::UpdateJobs;
use std::{
    collections::HashMap,
    fs,
    io::{ErrorKind, Read},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::LazyLock,
};
use time::OffsetDateTime;

static JOB_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("^upd_[0-9a-f]{32}$").unwrap());
static VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-qa\.[1-9][0-9]*)?$").unwrap()
});
const INVALID: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;
const MISSING: StatusCode = StatusCode::NOT_FOUND;

fn terminal(phase: &str) -> bool {
    matches!(
        phase,
        "COMPLETED" | "FAILED" | "REJECTED" | "RECOVERY_REQUIRED"
    )
}

fn directory(path: &Path) -> Result<(), StatusCode> {
    if !path.is_absolute() {
        return Err(INVALID);
    }
    match path.symlink_metadata() {
        Ok(m) if m.is_dir() => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Err(MISSING),
        _ => Err(INVALID),
    }
}

fn entries(path: &Path) -> Result<Vec<fs::DirEntry>, StatusCode> {
    match directory(path) {
        Err(MISSING) => return Ok(vec![]),
        result => result?,
    }
    let entries = path
        .read_dir()
        .map_err(|_| INVALID)?
        .take(10001)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| INVALID)?;
    if entries.len() > 10000 {
        return Err(INVALID);
    }
    Ok(entries)
}

fn read(path: &Path, max: u64) -> Result<Vec<u8>, StatusCode> {
    directory(path.parent().ok_or(MISSING)?).map_err(|_| MISSING)?;
    if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(MISSING);
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| INVALID)?;
    let mut data = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut data)
        .map_err(|_| INVALID)?;
    if data.len() as u64 > max {
        return Err(INVALID);
    }
    Ok(data)
}

fn decode(data: &[u8], id: &str) -> Result<Job, StatusCode> {
    let job: Job = serde_json::from_slice(data).map_err(|_| INVALID)?;
    if job.schema_version != 1
        || job.job_id != id
        || job.phase.trim().is_empty()
        || !(0..=100).contains(&job.percent)
    {
        return Err(INVALID);
    }
    Ok(job)
}
fn read_job(dir: &Path, id: &str) -> Result<Job, StatusCode> {
    decode(&read(&dir.join(id).join("status.json"), 64 << 10)?, id)
}

fn validate(id: &str) -> Result<&str, StatusCode> {
    let id = id.trim();
    JOB_ID
        .is_match(id)
        .then_some(id)
        .ok_or(StatusCode::BAD_REQUEST)
}

impl UpdateConfig {
    fn rollback_point(&self) -> Option<Rollback> {
        let path = self.state_dir.join("runtime/recovery.json");
        let value: Rollback = serde_json::from_slice(&read(&path, 4096).ok()?).ok()?;
        if !JOB_ID.is_match(value.job_id.trim())
            || !VERSION.is_match(value.target_version.trim())
            || !valid_hash(value.artifact_sha256.trim())
            || value.from_version != self.software_version.trim()
        {
            return None;
        }
        Some(value)
    }

    pub fn overview(&self, demo: bool) -> Result<Overview, StatusCode> {
        let mut view = Overview {
            enabled: self.enabled && !demo,
            current_version: self.software_version.trim().into(),
            ..Default::default()
        };
        if demo {
            return Ok(view);
        }
        match directory(&self.state_dir) {
            Err(MISSING) => return Ok(view),
            result => result?,
        }
        let mut statuses = HashMap::new();
        for name in ["staging", "jobs"] {
            let dir = self.state_dir.join(name);
            for entry in entries(&dir)? {
                let Some(id) = entry.file_name().to_str().map(String::from) else {
                    continue;
                };
                if !JOB_ID.is_match(&id) || !entry.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                let Ok(job) = read_job(&dir, &id) else {
                    continue;
                };
                let (Some(updated), Some(requested)) = (
                    parse_exact_instant(job.updated_at.trim()),
                    parse_exact_instant(job.requested_at.trim()),
                ) else {
                    continue;
                };
                statuses.insert(id, ((updated, requested, name == "jobs"), job));
            }
        }
        view.latest_job = statuses
            .into_values()
            .max_by(|(a, left), (b, right)| a.cmp(b).then_with(|| left.job_id.cmp(&right.job_id)))
            .map(|(_, status)| status);
        view.rollback = self.rollback_point();
        Ok(view)
    }

    pub fn update_status(&self, id: &str) -> Result<Job, StatusCode> {
        let id = validate(id)?;
        directory(&self.state_dir)?;
        match read_job(&self.state_dir.join("jobs"), id) {
            Err(MISSING) => {}
            other => return other,
        }
        let rejected = self.state_dir.join("requests/rejected");
        let stage = self.state_dir.join("staging");
        if directory(&rejected).is_ok() {
            let suffix = format!("-{id}.json");
            for entry in rejected.read_dir().map_err(|_| INVALID)? {
                if entry
                    .map_err(|_| INVALID)?
                    .file_name()
                    .to_string_lossy()
                    .ends_with(&suffix)
                {
                    let prior = match read_job(&stage, id) {
                        Err(MISSING) => Job::default(),
                        other => other?,
                    };
                    return Ok(Job {
                        schema_version: 1,
                        job_id: id.into(),
                        phase: "REJECTED".into(),
                        percent: 100,
                        message: "The local update helper rejected the staged request.".into(),
                        updated_at: iso(OffsetDateTime::now_utc().replace_nanosecond(0).unwrap()),
                        backup_path: None,
                        monitor_token: None,
                        ..prior
                    });
                }
            }
        }
        read_job(&stage, id)
    }

    pub fn update_events(&self, id: &str, after: i64, limit: i32) -> Result<EventPage, StatusCode> {
        let id = validate(id)?;
        if after < 0 || !(1..=100).contains(&limit) {
            return Err(StatusCode::BAD_REQUEST);
        }
        directory(&self.state_dir)?;
        let mut items = Vec::new();
        let mut count = 0;
        let mut last = None;
        let mut add = |job: Job| {
            count += 1;
            if count > after && items.len() < limit as usize {
                items.push(Event {
                    sequence: count,
                    status: Some(job),
                })
            }
        };
        for name in ["staging", "jobs"] {
            let path = self.state_dir.join(name).join(id).join("events.ndjson");
            let data = match read(&path, 16 << 20) {
                Err(MISSING) => continue,
                other => other?,
            };
            for (index, line) in std::str::from_utf8(&data)
                .map_err(|_| INVALID)?
                .lines()
                .enumerate()
            {
                if index >= 10000 {
                    return Err(INVALID);
                }
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(job) = decode(line.as_bytes(), id) else {
                    break;
                };
                last = Some((job.phase.clone(), job.percent, job.updated_at.clone()));
                add(job);
            }
        }
        let current = self.update_status(id)?;
        let terminal = terminal(&current.phase);
        if !last.is_some_and(|(phase, percent, time)| {
            phase == current.phase && percent == current.percent && time == current.updated_at
        }) {
            add(current);
        }
        Ok(EventPage {
            next_after: items.last().map_or(after.min(count), |i| i.sequence),
            items,
            terminal,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn update_events() {
        let tmp = tempfile::tempdir().unwrap();
        let config = UpdateConfig {
            state_dir: tmp.path().join("state"),
            ..Default::default()
        };
        let id = "upd_fedcba9876543210fedcba9876543210";
        assert!(matches!(config.update_status(id), Err(MISSING)));
        assert!(!config.state_dir.exists());
        for (name, phase) in [("staging", "VERIFYING"), ("jobs", "RECOVERY_REQUIRED")] {
            let dir = config.state_dir.join(name).join(id);
            fs::create_dir_all(&dir).unwrap();
            let data=serde_json::json!({"schemaVersion":1,"jobId":id,"phase":phase,"requestedAt":"2026-07-28T19:31:00Z","updatedAt":"2026-07-28T19:32:00Z"}).to_string();
            fs::write(dir.join("status.json"), &data).unwrap();
            fs::write(dir.join("events.ndjson"), data + "\n{").unwrap();
        }
        let overview = config.overview(false).unwrap();
        assert!(!overview.enabled);
        assert_eq!(overview.latest_job.unwrap().phase, "RECOVERY_REQUIRED");
        let events = config.update_events(id, 1, 10).unwrap();
        assert_eq!(events.next_after, 2);
        assert!(events.terminal);
        assert_eq!(events.items.len(), 1);
        assert_eq!(
            events.items[0].status.as_ref().unwrap().phase,
            "RECOVERY_REQUIRED"
        );
        assert!(config.overview(true).unwrap().latest_job.is_none());
    }
}
