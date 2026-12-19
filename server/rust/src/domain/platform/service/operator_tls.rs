use crate::domain::platform::{
    TlsCertificateMode, TlsConfigurationDto, TlsConfigurationUpdateDto, TlsJobDto, TlsJobPhase,
};
use crate::{common::bootstrap::Error, common::iso};
use regex::Regex;
use ring::rand::{SecureRandom, SystemRandom};
use serde::de::DeserializeOwned;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::LazyLock,
};
use time::OffsetDateTime;
use zeroize::Zeroizing;
static DOMAIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$").unwrap()
});
static JOB: LazyLock<Regex> = LazyLock::new(|| Regex::new("^tls_[a-f0-9]{32}$").unwrap());
#[derive(Debug)]
pub struct InvalidTlsRequest;
impl std::fmt::Display for InvalidTlsRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("invalid TLS request")
    }
}
impl std::error::Error for InvalidTlsRequest {}

#[derive(Clone)]
pub struct TlsService {
    pub enabled: bool,
    pub demo: bool,
    pub state_dir: PathBuf,
}
pub enum Action {
    Apply,
    TestDomain,
    TestCertificate,
}
impl Action {
    fn name(&self) -> &'static str {
        match self {
            Self::Apply => "APPLY",
            Self::TestDomain => "TEST_DOMAIN",
            Self::TestCertificate => "TEST_CERTIFICATE",
        }
    }
}
fn read<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, Error> {
    match fs::symlink_metadata(path) {
        Ok(m) if !m.is_file() => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
        _ => {}
    }
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let mut b = Vec::new();
    f.take(256 * 1024 + 1).read_to_end(&mut b)?;
    if b.len() > 256 * 1024 {
        return Err("TLS state document too large".into());
    }
    Ok(Some(serde_json::from_slice(&b)?))
}
fn queued(job_id: String) -> TlsJobDto {
    TlsJobDto {
        job_id,
        phase: TlsJobPhase::Queued,
        percent: 0,
        message: Some("operator.configuration.tls.job.queued".into()),
        updated_at: iso(OffsetDateTime::now_utc()),
        configuration: None,
    }
}
impl TlsService {
    fn state(&self) -> Result<PathBuf, Error> {
        let path = std::path::absolute(&self.state_dir)?;
        if self.demo
            || !self.enabled
            || path.components().count() < 3
            || path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err("managed HTTPS unavailable".into());
        }
        Ok(path)
    }
    pub fn configuration(&self) -> Result<TlsConfigurationDto, Error> {
        if self.demo || !self.enabled {
            return Ok(TlsConfigurationDto {
                capability: "BACKEND_UNAVAILABLE".into(),
                unavailable_reason: Some("operator.configuration.tls.backend.unavailable".into()),
                ..Default::default()
            });
        }
        let mut v = read::<TlsConfigurationDto>(&self.state()?.join("runtime/configuration.json"))?
            .unwrap_or_else(|| TlsConfigurationDto {
                auto_renew: true,
                ..Default::default()
            });
        v.capability = "AVAILABLE".into();
        v.unavailable_reason = None;
        v.domain = v.domain.trim().to_lowercase();
        v.contact_email = v.contact_email.trim().to_lowercase();
        for value in [
            &mut v.certificate_issuer,
            &mut v.certificate_expires_at,
            &mut v.updated_at,
        ] {
            *value = value
                .take()
                .map(|s| s.trim().into())
                .filter(|s: &String| !s.is_empty())
        }
        Ok(v)
    }
    pub fn status(&self, id: &str) -> Result<Option<TlsJobDto>, Error> {
        let dir = self.state()?;
        let id = id.trim();
        if !JOB.is_match(id) {
            return Err(InvalidTlsRequest.into());
        }
        if let Some(v) = read::<TlsJobDto>(&dir.join("runtime/jobs").join(id).join("status.json"))?
        {
            if v.job_id != id {
                return Err("TLS status job ID does not match".into());
            }
            return Ok(Some(v));
        }
        Ok(
            fs::symlink_metadata(dir.join(format!("inbox/requests/{id}.json")))
                .is_ok_and(|m| m.is_file())
                .then(|| queued(id.into())),
        )
    }
    fn validate(
        &self,
        action: &Action,
        v: &TlsConfigurationUpdateDto,
        actor: &str,
    ) -> Result<(), Error> {
        let domain = v.domain.trim().to_lowercase();
        if actor.is_empty()
            || actor.contains(['\n', '\r'])
            || actor.encode_utf16().count() > 160
            || v.domain.encode_utf16().count() > 253
            || v.contact_email.encode_utf16().count() > 254
            || v.certificate.encode_utf16().count() > 131072
            || v.private_key.encode_utf16().count() > 131072
        {
            return Err(InvalidTlsRequest.into());
        }
        if !v.enabled && !matches!(action, Action::Apply) {
            return Err(InvalidTlsRequest.into());
        }
        if v.enabled && !DOMAIN.is_match(&domain) {
            return Err(InvalidTlsRequest.into());
        }
        if v.mode == TlsCertificateMode::Automatic {
            if v.enabled && !v.contact_email.contains('@') {
                return Err(InvalidTlsRequest.into());
            }
        } else {
            let cert = !v.certificate.trim().is_empty();
            if cert == v.private_key.trim().is_empty() || v.auto_renew {
                return Err(InvalidTlsRequest.into());
            }
            let old = self.configuration()?;
            let reusable = old.certificate_configured
                && old.mode == TlsCertificateMode::Manual
                && old.domain == domain;
            if v.enabled && !matches!(action, Action::TestDomain) && !cert && !reusable {
                return Err(InvalidTlsRequest.into());
            }
        }
        Ok(())
    }
    pub fn enqueue(
        &self,
        action: Action,
        v: &TlsConfigurationUpdateDto,
        actor: &str,
    ) -> Result<TlsJobDto, Error> {
        let dir = self.state()?.join("inbox/requests");
        let actor = actor.trim();
        self.validate(&action, v, actor)?;
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&dir)?;
        let mut bytes = [0; 16];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| "TLS job ID unavailable")?;
        let job = queued(format!("tls_{}", hex::encode(bytes)));
        let payload = serde_json::json!({"schemaVersion":1,"jobId":job.job_id,"action":action.name(),"requestedAt":job.updated_at,"requestedBy":actor,"configuration":{"enabled":v.enabled,"mode":v.mode,"domain":v.domain.trim(),"contactEmail":v.contact_email.trim(),"autoRenew":v.auto_renew,"certificate":v.certificate.trim(),"privateKey":v.private_key.trim()}});
        let data = Zeroizing::new(serde_json::to_vec(&payload)?);
        let mut tmp = tempfile::Builder::new()
            .prefix(&format!(".{}", job.job_id))
            .suffix(".tmp")
            .tempfile_in(&dir)?;
        tmp.write_all(&data)?;
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(dir.join(format!("{}.json", job.job_id)))?;
        directory.sync_all()?;
        Ok(job)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn operator_tls_worker_request() {
        let root = tempfile::tempdir().unwrap();
        let inbox = root.path().join("inbox/requests");
        fs::create_dir_all(&inbox).unwrap();
        let mut service = TlsService {
            state_dir: root.path().into(),
            enabled: true,
            demo: true,
        };
        let update:TlsConfigurationUpdateDto=serde_json::from_str(r#"{"enabled":true,"domain":"test.example","mode":"MANUAL","certificate":"fake-chain","privateKey":"fake-key"}"#).unwrap();
        assert!(
            service
                .enqueue(Action::Apply, &update, "operator-id")
                .is_err()
        );
        assert_eq!(fs::read_dir(&inbox).unwrap().count(), 0);
        service.demo = false;
        let job = service
            .enqueue(Action::Apply, &update, "operator-id")
            .unwrap();
        assert!(!serde_json::to_string(&job).unwrap().contains("fake-"));
        assert!(!serde_json::to_string(&update).unwrap().contains("fake-"));
        let data = fs::read(inbox.join(format!("{}.json", job.job_id))).unwrap();
        let task: serde_json::Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(task["requestedBy"], "operator-id");
        assert_eq!(task["configuration"]["privateKey"], "fake-key");
        assert_eq!(
            service.status(&job.job_id).unwrap().unwrap().phase,
            TlsJobPhase::Queued
        );
    }
}
