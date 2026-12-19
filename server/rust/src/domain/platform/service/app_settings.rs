use crate::domain::platform::AppSettings;
use crate::{
    common::bootstrap::Error,
    common::{
        changes::{Changes, Subscription},
        iso,
    },
};
use mongodb::{Database, bson::doc, options::ReturnDocument};
use std::sync::{Arc, RwLock};
use time::OffsetDateTime;
use tokio::sync::Mutex;
fn normalized(emails: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    emails
        .into_iter()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty() && seen.insert(s.clone()))
        .collect()
}
#[derive(Clone)]
pub struct Settings {
    db: Database,
    lock: Arc<Mutex<()>>,
    snapshot: Arc<RwLock<AppSettings>>,
}
impl Settings {
    pub async fn start(db: Database, changes: &Changes) -> Self {
        let s = Self {
            db,
            lock: Default::default(),
            snapshot: Default::default(),
        };
        let _ = s.refresh().await;
        let watcher = s.clone();
        changes.watch(Subscription::cache(
            "appSettings",
            vec![AppSettings::COLLECTION],
            move || {
                let s = watcher.clone();
                async move { s.refresh().await }
            },
        ));
        s
    }
    pub async fn refresh(&self) -> mongodb::error::Result<()> {
        let _guard = self.lock.lock().await;
        let mut v = self
            .db
            .collection::<AppSettings>(AppSettings::COLLECTION)
            .find_one(doc! {"settingsKey":"global"})
            .await?
            .unwrap_or_default();
        v.admin_emails = normalized(v.admin_emails);
        *self.snapshot.write().unwrap() = v;
        Ok(())
    }
    pub fn is_admin_email(&self, email: &str) -> bool {
        let v = self.snapshot.read().unwrap();
        v.admin_access_enabled.unwrap_or(true)
            && v.admin_emails.contains(&email.trim().to_lowercase())
    }
    pub fn admin_emails(&self) -> Vec<String> {
        self.snapshot.read().unwrap().admin_emails.clone()
    }
    pub async fn update_admin_emails(&self, emails: Vec<String>) -> Result<Vec<String>, Error> {
        let _guard = self.lock.lock().await;
        let change = doc! {"$set":{"adminAccessEnabled":true,"adminEmails":normalized(emails),"updatedDate":iso(OffsetDateTime::now_utc())}};
        let v = self
            .db
            .collection::<AppSettings>(AppSettings::COLLECTION)
            .find_one_and_update(doc! {"settingsKey":"global"}, change)
            .return_document(ReturnDocument::After)
            .await?
            .ok_or("application settings seed is missing")?;
        let result = v.admin_emails.clone();
        *self.snapshot.write().unwrap() = v;
        Ok(result)
    }
}
impl Settings {
    pub fn admin_emails_among(&self, emails: &[String]) -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        emails
            .iter()
            .filter(|e| self.is_admin_email(e) && seen.insert(e.as_str()))
            .cloned()
            .collect()
    }
}
