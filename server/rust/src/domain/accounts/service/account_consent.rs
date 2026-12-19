use crate::common::{iso, mongo_id};
use crate::domain::accounts::{Consent, PrivacyConsent};
use mongodb::{
    Database,
    bson::{doc, oid::ObjectId},
    error::Result,
};
use time::OffsetDateTime;
impl From<PrivacyConsent> for Consent {
    fn from(v: PrivacyConsent) -> Self {
        Self {
            id: v.id,
            user_id: v.user_id,
            revision_id: v.revision_id,
            revision_version: v.revision_version,
            approved_optional_section_ids: v.approved_optional_section_ids,
            accepted_at_iso: v.accepted_at_iso,
            updated_at_iso: v.updated_at_iso,
            source: v.source,
        }
    }
}
pub struct Consents<'a>(pub &'a Database);
impl Consents<'_> {
    fn collection(&self) -> mongodb::Collection<PrivacyConsent> {
        self.0.collection(PrivacyConsent::COLLECTION)
    }
    async fn find(&self, user: &str, revision: &str) -> Result<Option<PrivacyConsent>> {
        self.collection()
            .find_one(doc! {"userId":user,"revisionId":revision})
            .await
    }
    pub async fn latest(&self, user: &str) -> Result<Option<Consent>> {
        Ok(self
            .collection()
            .find_one(doc! {"userId":user})
            .sort(doc! {"updatedAtIso":-1})
            .await?
            .map(Into::into))
    }
    pub async fn for_revision_or_latest(
        &self,
        user: &str,
        revision: &str,
    ) -> Result<Option<Consent>> {
        match self.find(user, revision).await? {
            Some(v) => Ok(Some(v.into())),
            None => self.latest(user).await,
        }
    }
    pub async fn record(
        &self,
        user: &str,
        revision: &str,
        version: i32,
        optional: Vec<String>,
        source: &str,
    ) -> Result<Consent> {
        let now = iso(OffsetDateTime::now_utc());
        let mut v = self.find(user, revision).await?.unwrap_or_default();
        if v.id.trim().is_empty() {
            v.id = ObjectId::new().to_hex()
        }
        if v.accepted_at_iso.trim().is_empty() || v.revision_version.unwrap_or_default() < version {
            v.accepted_at_iso = now.clone()
        }
        v.user_id = user.into();
        v.revision_id = revision.into();
        v.revision_version = Some(version);
        v.approved_optional_section_ids = optional;
        v.source = source.into();
        v.updated_at_iso = now;
        self.collection()
            .replace_one(doc! {"_id":mongo_id::value(&v.id)}, &v)
            .upsert(true)
            .await?;
        Ok(v.into())
    }
}
