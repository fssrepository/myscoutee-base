use super::*;
use crate::{
    common::{bootstrap::Error, signatures::sha256},
    domain::platform::{
        OperatorUpdateManifestDto as Manifest, parse_version,
        service::operator_update_release::ReleasePage, valid_announcement_id,
    },
};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::json;
use std::{
    io::{self, Write},
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    sync::Arc,
};
use tokio::{sync::Mutex, task::spawn_blocking};
const CONFLICT: StatusCode = StatusCode::CONFLICT;

pub struct UpdateJobs {
    pub config: UpdateConfig,
    active: Arc<Mutex<()>>,
}

impl UpdateJobs {
    pub fn new(config: UpdateConfig) -> Self {
        Self {
            config,
            active: Default::default(),
        }
    }

    // Only the selection comes from the operator. Fetch the signed metadata again
    // even if the UI just read the same release.
    pub async fn approve(
        &self,
        actor: &str,
        announcement: &str,
        rollback: Option<&str>,
        notify: impl AsyncFnOnce(&ReleasePage) -> Result<(), StatusCode>,
    ) -> Result<Job, StatusCode> {
        let c = &self.config;
        if !c.enabled {
            return Err(CONFLICT);
        }
        let actor = actor.trim();
        if actor.is_empty() || actor.contains(['\n', '\r']) || actor.encode_utf16().count() > 160 {
            return Err(StatusCode::BAD_REQUEST);
        }
        let retained = if let Some(id) = rollback {
            let id = validate(id)?.to_owned();
            let config = c.clone();
            Some(
                spawn_blocking(move || {
                    directory(&config.state_dir)?;
                    config
                        .rollback_point()
                        .filter(|p| p.job_id == id)
                        .ok_or(CONFLICT)
                })
                .await
                .map_err(|_| INVALID)??,
            )
        } else {
            if !valid_announcement_id(announcement.trim()) {
                return Err(StatusCode::BAD_REQUEST);
            }
            None
        };
        let page = c
            .releases(retained.as_ref().map(|p| p.target_version.as_str()))
            .await?;
        if retained.is_none() {
            notify(&page).await?
        }
        let item = page.items.into_iter().next().ok_or(CONFLICT)?;
        let m = item.update_manifest.ok_or(CONFLICT)?;
        if !VERSION.is_match(&m.release_version) {
            return Err(StatusCode::BAD_REQUEST);
        }
        let version = |s: &str| parse_version(s).map_err(|_| CONFLICT);
        let current = version(c.software_version.trim())?;
        if let Some(point) = &retained {
            if point.artifact_sha256 != m.artifact_sha256 {
                return Err(CONFLICT);
            }
        } else if item.announcement_id != announcement.trim()
            || version(&m.release_version)? <= current
            || current < version(&m.minimum_compatible_version)?
            || current > version(&m.maximum_compatible_version)?
        {
            return Err(CONFLICT);
        }
        let guard = self.active.clone().try_lock_owned().map_err(|_| CONFLICT)?;
        let config = c.clone();
        let actor = actor.to_string();
        spawn_blocking(move || {
            let (dir, job, token) = config.prepare(actor, item.update_manifest_hash, &m)?;
            let durable = job.clone();
            // The detached download owns the lock until the request is visible to the host.
            spawn_blocking(move || {
                let _guard = guard;
                config.stage(dir, durable, m, retained.map(|p| p.job_id));
            });
            Ok(Job {
                monitor_token: token,
                ..job
            })
        })
        .await
        .map_err(|_| INVALID)?
    }
}

fn now() -> String {
    iso(OffsetDateTime::now_utc().replace_nanosecond(0).unwrap())
}
fn random_hex<const N: usize>() -> Result<String, StatusCode> {
    let mut data = [0; N];
    SystemRandom::new().fill(&mut data).map_err(|_| INVALID)?;
    Ok(hex::encode(data))
}

fn sync_dir(dir: &Path) -> io::Result<()> {
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(dir)?
        .sync_all()
}

fn atomic_json(dir: &Path, name: &str, data: &[u8], replace: bool) -> io::Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(data)?;
    temp.as_file().sync_all()?;
    let path = dir.join(name);
    if replace {
        temp.persist(path)?;
    } else {
        temp.persist_noclobber(path)?;
    }
    sync_dir(dir)
}

fn write_status(dir: &Path, job: &Job) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(job)?;
    atomic_json(dir, "status.json", &bytes, true)?;
    bytes.push(b'\n');
    let mut events = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("events.ndjson"))?;
    events.write_all(&bytes)?;
    events.sync_all()
}

fn status(dir: &Path, job: &mut Job, phase: &str, percent: i32, message: &str) -> io::Result<()> {
    job.phase = phase.into();
    job.percent = percent;
    job.message = message.into();
    job.updated_at = now();
    write_status(dir, job)
}

impl UpdateConfig {
    fn ready_to_stage(&self, size: u64) -> Result<(), StatusCode> {
        let root = &self.state_dir;
        if !root.is_absolute() {
            return Err(INVALID);
        }
        for path in [
            root.clone(),
            root.join("staging"),
            root.join("jobs"),
            root.join("requests"),
        ] {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&path)
                .map_err(|_| INVALID)?;
            directory(&path)?;
        }
        for e in entries(&root.join("requests"))? {
            if e.file_name()
                .to_str()
                .is_some_and(|s| s.starts_with("upd_") && s.ends_with(".json"))
                && e.file_type().map_err(|_| INVALID)?.is_file()
            {
                return Err(CONFLICT);
            }
        }
        let jobs = root.join("jobs");
        for e in entries(&jobs)? {
            let name = e.file_name();
            let Some(id) = name.to_str().filter(|s| JOB_ID.is_match(s)) else {
                continue;
            };
            if !e.file_type().map_err(|_| INVALID)?.is_dir() {
                continue;
            }
            match read_job(&jobs, id) {
                Err(MISSING) => continue,
                Err(code) => return Err(code),
                Ok(job) if !terminal(&job.phase) => return Err(CONFLICT),
                _ => {}
            }
        }
        let needed = size
            .checked_add(self.staging_safety_reserve_bytes)
            .ok_or(CONFLICT)?;
        let fs = rustix::fs::statvfs(root.join("staging")).map_err(|_| INVALID)?;
        if fs.f_bavail.saturating_mul(fs.f_frsize) < needed {
            return Err(StatusCode::INSUFFICIENT_STORAGE);
        }
        Ok(())
    }

    fn prepare(
        &self,
        actor: String,
        hash: String,
        m: &Manifest,
    ) -> Result<(PathBuf, Job, Option<String>), StatusCode> {
        self.ready_to_stage(m.artifact_size_bytes as u64)?;
        let id = format!("upd_{}", random_hex::<16>()?);
        let staging = self.state_dir.join("staging");
        let dir = staging.join(&id);
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| INVALID)?;
        sync_dir(&staging).map_err(|_| INVALID)?;
        let timestamp = now();
        let job = Job {
            schema_version: 1,
            job_id: id,
            phase: "CHECKING".into(),
            percent: 5,
            message: "Checking the signed update manifest.".into(),
            updated_at: timestamp.clone(),
            requested_at: timestamp,
            requested_by: actor,
            manifest_hash: hash,
            current_version: self.software_version.trim().into(),
            target_version: m.release_version.clone(),
            channel: m.channel.clone(),
            artifact_sha256: m.artifact_sha256.clone(),
            ..Default::default()
        };
        write_status(&dir, &job).map_err(|_| INVALID)?;
        let token = if self.monitor_enabled {
            let token = random_hex::<32>()?;
            let monitor = json!({"jobId":job.job_id,"tokenSha256":&sha256(token.as_bytes())[7..],"expiresAt":OffsetDateTime::now_utc().unix_timestamp()+3600});
            atomic_json(&dir, "monitor.json", monitor.to_string().as_bytes(), false)
                .map_err(|_| INVALID)?;
            Some(token)
        } else {
            None
        };
        Ok((dir, job, token))
    }

    fn stage(&self, dir: PathBuf, mut job: Job, m: Manifest, rollback: Option<String>) {
        let partial = dir.join(".artifact.part");
        let result = (|| -> Result<(), Error> {
            const MESSAGE: &str = "Downloading the registry-signed Debian package.";
            status(&dir, &mut job, "DOWNLOADING", 10, MESSAGE)?;
            let size = m.artifact_size_bytes as u64;
            let mut progress = Ok(());
            tokio::runtime::Handle::current().block_on(self.download(
                &m.artifact_url,
                &partial,
                size,
                |written| {
                    let percent = 10 + ((written as u128 * 50) / size as u128) as i32;
                    if percent >= job.percent + 5 && progress.is_ok() {
                        progress = status(&dir, &mut job, "DOWNLOADING", percent, MESSAGE);
                    }
                },
            ))?;
            progress?;
            verify_artifact(&partial, &m)?;
            fs::hard_link(&partial, dir.join("myscoutee.deb"))?;
            fs::remove_file(&partial)?;
            sync_dir(&dir)?;
            status(
                &dir,
                &mut job,
                "STAGING",
                65,
                "Publishing the verified package to the local update helper.",
            )?;
            let request = json!({
             "schema_version":1,"job_id":job.job_id,"requested_at":job.requested_at,"requested_by":job.requested_by,
             "manifest_hash":job.manifest_hash,"release_version":m.release_version,"channel":m.channel,
             "artifact_name":"myscoutee.deb","artifact_size_bytes":m.artifact_size_bytes,"artifact_sha256":m.artifact_sha256,
             "package_signing_key_id":m.package_signing_key_id,"package_signature":m.package_signature,"rollback_job_id":rollback,
            });
            atomic_json(
                &self.state_dir.join("requests"),
                &format!("{}.json", job.job_id),
                request.to_string().as_bytes(),
                false,
            )?;
            Ok(())
        })();
        let saved = if result.is_err() {
            let _ = fs::remove_file(&partial);
            status(
                &dir,
                &mut job,
                "FAILED",
                100,
                "The verified update could not be staged.",
            )
        } else {
            status(
                &dir,
                &mut job,
                "AWAITING_HOST",
                70,
                "Waiting for the local privileged update helper.",
            )
        };
        if saved.is_err() {
            eprintln!("cannot record update staging result")
        }
    }
}

fn verify_artifact(path: &Path, m: &Manifest) -> Result<(), Error> {
    let mut f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = f.metadata()?;
    if !meta.is_file() || meta.len() != m.artifact_size_bytes as u64 {
        return Err("invalid update size".into());
    }
    let mut hash = digest::Context::new(&digest::SHA256);
    let mut buf = [0; 65536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    if format!("sha256:{}", hex::encode(hash.finish().as_ref())) != m.artifact_sha256 {
        return Err("invalid update digest".into());
    }
    Ok(())
}
