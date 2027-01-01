use super::{integration_token::*, mcp_authorization::OAuth};
use crate::domain::integrations::{IntegrationAccess, Mode};
use axum::http::StatusCode;
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
const FAILURE: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;

pub(super) struct Profile {
    pub account: String,
    pub name: Option<String>,
    pub workspace: String,
    pub access: IntegrationAccess,
}
fn mode(s: &str) -> Mode {
    match s.to_ascii_lowercase().as_str() {
        "full" => Mode::Full,
        "read" => Mode::Read,
        "write" => Mode::Write,
        _ => Mode::Blocked,
    }
}

pub(crate) fn profile_access(row: &Document) -> Option<IntegrationAccess> {
    let value = match row.get("integrationAccess") {
        None | Some(Bson::Null) => return Some(IntegrationAccess::default()),
        Some(value) => value.as_document()?,
    };
    let mut access = IntegrationAccess {
        revision: match value.get("revision") {
            None | Some(Bson::Null) => 0,
            Some(Bson::Int32(v)) => i64::from(*v),
            Some(v) => v.as_i64()?,
        },
        mcp: match value.get("mcp") {
            None | Some(Bson::Null) => Mode::Blocked,
            Some(v) => mode(v.as_str()?),
        },
        ..Default::default()
    };
    let clients = match value.get("clients") {
        None | Some(Bson::Null) => return Some(access),
        Some(v) => v.as_document()?,
    };
    for (k, v) in clients {
        access.clients.insert(k.clone(), mode(v.as_str()?));
    }
    Some(access)
}

pub(super) async fn load_profile(
    db: &Database,
    id: &str,
) -> mongodb::error::Result<Option<Profile>> {
    let Some(row) = db
        .collection::<Document>("users")
        .find_one(doc! {"userId":id})
        .projection(
            doc! {"userId":1,"accountUserId":1,"name":1,"workspaceGroupId":1,"integrationAccess":1},
        )
        .await?
    else {
        return Ok(None);
    };
    let access = profile_access(&row)
        .ok_or_else(|| mongodb::error::Error::custom("invalid integration access"))?;
    Ok(Some(Profile {
        account: row
            .get_str("accountUserId")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(id)
            .into(),
        name: row.get_str("name").ok().map(str::to_string),
        workspace: row.get_str("workspaceGroupId").unwrap_or_default().into(),
        access,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientUpdate {
    id: String,
    access_mode: Mode,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessUpdate {
    #[serde(default)]
    access_revision: i64,
    mcp_access: Mode,
    clients: Vec<ClientUpdate>,
}

impl Tokens<'_> {
    pub async fn save_access(
        &self,
        owner: &str,
        scope: &str,
        r: AccessUpdate,
    ) -> Result<(), StatusCode> {
        if r.access_revision < 0 || r.clients.len() > MAX_TOKENS * 2 {
            return Err(StatusCode::BAD_REQUEST);
        }
        let p = load_profile(self.db, owner)
            .await
            .map_err(|_| FAILURE)?
            .ok_or(StatusCode::NOT_FOUND)?;
        let rev = p.access.revision;
        if rev != r.access_revision {
            return Err(StatusCode::CONFLICT);
        }
        let mut allowed = HashSet::new();
        let mut seen = HashSet::new();
        let mut next = Document::new();
        for t in self.active(owner).await? {
            if scope_of(&t) == scope || scope_of(&t) == MCP {
                allowed.insert(t.id.clone());
            }
            next.insert(&t.id, stored(p.access.effective(&t.id, false)));
        }
        for client in r.clients {
            if client.id.is_empty() || !seen.insert(client.id.clone()) {
                return Err(StatusCode::BAD_REQUEST);
            }
            if !allowed.contains(&client.id) {
                return Err(StatusCode::CONFLICT);
            }
            next.insert(client.id, stored(client.access_mode));
        }
        let filter = if rev == 0 {
            doc! {"userId":owner,"$or":[{"integrationAccess.revision":0},{"integrationAccess":null}]}
        } else {
            doc! {"userId":owner,"integrationAccess.revision":rev}
        };
        let value = doc! {"revision":rev.checked_add(1).ok_or(StatusCode::CONFLICT)?,"mcp":stored(r.mcp_access),"clients":next};
        let result = self
            .db
            .collection::<Document>("users")
            .update_one(filter, doc! {"$set":{"integrationAccess":value}})
            .await
            .map_err(|_| FAILURE)?;
        if result.modified_count != 1 {
            return Err(StatusCode::CONFLICT);
        }
        Ok(())
    }
}

// Spring Data stores enum names. The API uses the lower-case JSON values.
fn stored(m: Mode) -> &'static str {
    match m {
        Mode::Read => "READ",
        Mode::Write => "WRITE",
        Mode::Full => "FULL",
        Mode::Blocked => "BLOCKED",
    }
}

impl OAuth<'_> {
    pub async fn settings(
        &self,
        owner: &str,
        scope: &str,
        remote: bool,
    ) -> Result<Value, StatusCode> {
        let p = load_profile(self.tokens.db, owner)
            .await
            .map_err(|_| FAILURE)?
            .ok_or(StatusCode::NOT_FOUND)?;
        let mut keys = Vec::new();
        let mut clients = Vec::new();
        for t in self.tokens.active(owner).await? {
            let view = token_view(&t, p.access.effective(&t.id, false));
            if scope_of(&t) == MCP {
                let manual = t.oauth_client_id.is_empty();
                clients.push(json!({"token":view,"redirectUri":t.redirect_uri,"manual":manual,"clientId":if manual{&t.id}else{&t.oauth_client_id}}));
            } else if scope_of(&t) == scope {
                keys.push(view)
            }
        }
        let mcp = json!({"resource":self.endpoint.resource(),"maxClients":MAX_TOKENS,"remoteEnabled":remote,"clients":clients,"accessMode":p.access.mcp});
        if scope == MCP {
            return Ok(mcp);
        }
        Ok(
            json!({"baseUrl":if scope==ADMIN{"/api/admin-client/v1"}else{self.endpoint.base_url.as_str()},"maxActiveTokens":MAX_TOKENS,"maxBatchSize":MAX_BATCH,"tokens":keys,"mcp":mcp,"accessRevision":p.access.revision}),
        )
    }
}
