use crate::common::bootstrap::{Databases, Error, env_or};
use reqwest::{Client, Url};
use serde_json::json;
use std::time::Duration;
use tokio::{
    sync::oneshot,
    task::JoinHandle,
    time::{sleep, timeout},
};
use zeroize::Zeroizing;
pub struct Publisher {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}
struct Receiver {
    client: Client,
    url: Url,
    service: String,
    instance: String,
    token: Zeroizing<String>,
    file: String,
}
impl Receiver {
    async fn send(&self, ready: bool) -> bool {
        let from_file;
        let token = if self.token.trim().is_empty() && !self.file.trim().is_empty() {
            from_file = Zeroizing::new(
                tokio::fs::read_to_string(&self.file)
                    .await
                    .unwrap_or_default(),
            );
            from_file.trim()
        } else {
            self.token.trim()
        };
        if token.len() < 32 {
            return false;
        }
        self.client
            .post(self.url.clone())
            .bearer_auth(token)
            .header("X-MyScoutee-Service", &self.service)
            .json(&json!({"instance":self.instance,"ready":ready}))
            .send()
            .await
            .is_ok_and(|v| v.status() == 204)
    }
}
impl Publisher {
    pub fn start(db: Databases) -> Result<Option<Self>, Error> {
        if !env_or("MYSCOUTEE_RUNTIME_STATUS_ENABLED", "false").eq_ignore_ascii_case("true") {
            return Ok(None);
        }
        let url = Url::parse(&env_or("MYSCOUTEE_RUNTIME_STATUS_URL", ""))?;
        let service = env_or("MYSCOUTEE_RUNTIME_STATUS_SERVICE", "profilemanagement");
        if !url.has_host()
            || !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || !(1..=64).contains(&service.len())
            || !service
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err("invalid runtime-status configuration".into());
        }
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(1))
            .timeout(Duration::from_secs(1))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let receiver = Receiver {
            client,
            url,
            service,
            instance: uuid::Uuid::new_v4().to_string(),
            token: Zeroizing::new(env_or("MYSCOUTEE_RUNTIME_STATUS_TOKEN", "")),
            file: env_or("MYSCOUTEE_RUNTIME_STATUS_TOKEN_FILE", ""),
        };
        let (stop, mut signal) = oneshot::channel();
        let task = tokio::spawn(async move {
            let mut available = true;
            loop {
                tokio::select! {_=&mut signal=>break,_=async{
                let ready=matches!(timeout(Duration::from_secs(3),db.ready()).await,Ok(Ok(())));
                let ok=receiver.send(ready).await;
                if ok!=available{available=ok;eprintln!("runtime-status receiver available={ok}")}
                sleep(Duration::from_secs(5)).await;
                }=>{}}
            }
            receiver.send(false).await;
        });
        Ok(Some(Self { stop, task }))
    }
    pub async fn close(self) {
        let _ = self.stop.send(());
        let _ = self.task.await;
    }
}
