use crate::common::mongo_id;
use crate::domain::integrations::McpAuthorization;
use mongodb::{
    Collection, Database,
    bson::{DateTime, Document, doc},
    error::Result,
    options::ReturnDocument,
};
pub struct Authorizations<'a>(pub &'a Database);
fn active(mut filter: Document) -> Document {
    filter.insert("revoked", doc! {"$ne":true});
    filter.insert("expiresAt", doc! {"$gt":DateTime::now()});
    filter
}
impl Authorizations<'_> {
    fn collection(&self) -> Collection<McpAuthorization> {
        self.0.collection(McpAuthorization::COLLECTION)
    }
    pub async fn save(&self, v: &McpAuthorization) -> Result<()> {
        self.collection().insert_one(v).await?;
        Ok(())
    }
    pub async fn active_grant(
        &self,
        id: &str,
        owner: &str,
        client: &str,
        resource: &str,
    ) -> Result<Option<McpAuthorization>> {
        self.collection().find_one(active(doc!{"_id":mongo_id::value(id),"kind":"grant","ownerUserId":owner,"clientId":client,"resource":resource})).await
    }
    pub async fn consume_code(
        &self,
        hash: &str,
        client: &str,
        redirect: &str,
        resource: &str,
        challenge: &str,
    ) -> Result<Option<McpAuthorization>> {
        self.collection().find_one_and_delete(active(doc!{"_id":mongo_id::value(hash),"kind":"code","clientId":client,"redirectUri":redirect,"resource":resource,"challenge":challenge})).await
    }
    pub async fn access(&self, hash: &str, resource: &str) -> Result<Option<McpAuthorization>> {
        self.collection().find_one(active(doc!{"kind":"grant","accessHash":hash,"accessExpiresAt":{"$gt":DateTime::now()},"resource":resource})).await
    }
    pub async fn rotate(
        &self,
        hash: &str,
        client: &str,
        resource: &str,
        access: &str,
        refresh: &str,
    ) -> Result<Option<McpAuthorization>> {
        let filter = active(
            doc! {"kind":"grant","refreshHash":hash,"clientId":client,"resource":resource,"usedRefreshHashes.4095":{"$exists":false}},
        );
        let expires = DateTime::from_millis(DateTime::now().timestamp_millis() + 3600000);
        let change = doc! {"$set":{"accessHash":access,"refreshHash":refresh,"accessExpiresAt":expires},"$addToSet":{"usedRefreshHashes":hash}};
        self.collection()
            .find_one_and_update(filter, change)
            .return_document(ReturnDocument::After)
            .await
    }
    async fn revoke(&self, filter: Document) -> Result<()> {
        self.collection()
            .update_many(filter, doc! {"$set":{"revoked":true}})
            .await?;
        Ok(())
    }
    pub async fn revoke_replayed_refresh(&self, hash: &str, client: &str) -> Result<()> {
        self.revoke(doc! {"kind":"grant","clientId":client,"usedRefreshHashes":hash})
            .await
    }
    pub async fn revoke_client(&self, client: &str) -> Result<()> {
        self.revoke(doc! {"$or":[{"tokenId":client},{"clientId":client}]})
            .await
    }
}
