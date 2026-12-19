use super::identity::{initials, new_account, stable_id};
use crate::domain::platform::service::DeploymentFirebaseRuntime;
use crate::{
    common::{
        bootstrap::{Databases, Error, env_or, header, is_demo},
        first_non_blank, mongo_id,
    },
    domain::{
        accounts::{
            AuthenticatedActor, FirebaseCredential, FirebaseVerifier, SESSION_HEADER,
            SessionProfile, Sessions, bearer_token, development_identity_email, query,
        },
        platform::{Bootstrap, Runtime, Settings},
    },
};
use axum::http::{HeaderMap, StatusCode, Uri};
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
    error::{ErrorKind, WriteFailure},
    options::ReturnDocument,
};
use serde::Deserialize;
use std::sync::{Arc, Mutex};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LoginRequest {
    pub attempt_id: String,
    pub provider: Option<String>,
    pub email: Option<String>,
    pub password: Option<String>,
}
pub struct Principal {
    pub workspace: Option<serde_json::Value>,
    pub actor: AuthenticatedActor,
    pub user: Option<Document>,
    pub session_id: String,
    pub provider: String,
    pub admin: bool,
    pub operator: bool,
    pub verified: bool,
}
pub type Workspace = fn(
    Database,
    Document,
    Uri,
) -> futures_util::future::BoxFuture<
    'static,
    Result<(Document, Option<serde_json::Value>), StatusCode>,
>;
pub struct AccountLogin {
    pub notifications: crate::domain::notifications::Routing,
    pub workspace: Option<Workspace>,
    pub databases: Databases,
    pub config: Arc<Runtime>,
    pub firebase: Arc<DeploymentFirebaseRuntime>,
    limit: i32,
    real: Settings,
    demo: Settings,
    passwords: Bootstrap,
    verifier: Mutex<Option<(String, Arc<FirebaseVerifier>)>>,
}
pub struct Accounts<'a> {
    pub sessions: Sessions<'a>,
    pub settings: &'a Settings,
    login: &'a AccountLogin,
}
const INVALID: StatusCode = StatusCode::UNAUTHORIZED;
const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
fn field<'a>(row: Option<&'a Document>, key: &str) -> &'a str {
    row.and_then(|r| r.get_str(key).ok())
        .unwrap_or_default()
        .trim()
}
impl Principal {
    pub fn session_profile(&self) -> SessionProfile {
        let u = self.user.as_ref();
        let a = &self.actor;
        let name = first_non_blank([field(u, "name"), &a.email, &a.user_id])
            .unwrap_or_default()
            .to_owned();
        let mut initials = field(u, "initials").to_owned();
        if initials.is_empty() {
            initials = name.chars().take(1).collect::<String>().to_uppercase()
        }
        SessionProfile {
            id: a.user_id.clone(),
            name,
            initials,
            email: a.email.clone(),
            image_url: u
                .and_then(|r| r.get_array("images").ok())
                .and_then(|v| {
                    v.iter()
                        .filter_map(Bson::as_str)
                        .find(|s| !s.trim().is_empty())
                })
                .map(str::to_owned),
        }
    }
    pub fn alert_path(&self) -> &'static str {
        if self.operator {
            "/operator"
        } else if self.admin {
            "/admin"
        } else {
            "/game"
        }
    }
}
impl AccountLogin {
    pub fn roles(&self, demo: bool) -> crate::domain::notifications::service::RolePublisher<'_> {
        use crate::domain::notifications::{Outbox, service::RolePublisher};
        let (db, settings) = if demo {
            (&self.databases.demo, &self.demo)
        } else {
            (&self.databases.real, &self.real)
        };
        RolePublisher {
            config: &self.config,
            settings,
            outbox: Outbox {
                db,
                demo,
                firebase: self.config.firebase_enabled(),
                routing: self.notifications,
                group: None,
            },
        }
    }

    pub async fn start(db: &Databases) -> Result<Self, Error> {
        let limit = env_or("AUTH_MAX_ACTIVE_SESSIONS", "-1").parse::<i32>()?;
        if limit != -1 && limit < 1 {
            return Err("invalid max-active-sessions".into());
        }
        let config = Arc::new(Runtime::load());
        let firebase =
            DeploymentFirebaseRuntime::start(&db.real, &db.changes, config.clone()).await?;
        let real = Settings::start(db.real.clone(), &db.changes).await;
        let demo = if db.shared {
            real.clone()
        } else {
            Settings::start(db.demo.clone(), &db.demo_changes).await
        };
        Ok(Self {
            config,
            databases: db.clone(),
            limit,
            firebase,
            verifier: Mutex::new(None),
            workspace: None,
            notifications: Default::default(),
            passwords: Bootstrap::default(),
            real,
            demo,
        })
    }
    pub fn select(&self, uri: &Uri, h: &HeaderMap) -> Accounts<'_> {
        let demo = if uri.path() == "/media/private" {
            crate::common::bootstrap::resolve_demo(uri.path(), h, "", false)
        } else {
            is_demo(h, &query(uri, "sessionKind").unwrap_or_default())
        };
        let (db, settings) = if demo {
            (&self.databases.demo, &self.demo)
        } else {
            (&self.databases.real, &self.real)
        };
        Accounts {
            sessions: Sessions {
                db,
                demo,
                limit: self.limit,
            },
            settings,
            login: self,
        }
    }
}
impl Accounts<'_> {
    pub fn db(&self) -> &Database {
        self.sessions.db
    }
    async fn lookup(&self, key: &str, id: &str) -> Result<Option<Document>, StatusCode> {
        if id.is_empty() {
            return Ok(None);
        }
        let value = if key == "_id" {
            mongo_id::value(id)
        } else {
            Bson::String(id.into())
        };
        self.db()
            .collection::<Document>("users")
            .find_one(doc! {key:value})
            .await
            .map_err(|_| STORAGE)
    }
    pub async fn find_user(&self, id: &str) -> Result<Option<Document>, StatusCode> {
        match self.lookup("userId", id.trim()).await? {
            Some(u) => Ok(Some(u)),
            None => self.lookup("_id", id.trim()).await,
        }
    }
    fn principal(&self, user: Option<Document>, id: &str, mail: &str) -> Principal {
        let row = user.as_ref();
        let uid = first_non_blank([field(row, "userId"), id])
            .unwrap_or_default()
            .to_owned();
        let operator = row.is_some_and(|u| u.get_bool("operator").unwrap_or(false));
        let email = first_non_blank([mail, field(row, "email")])
            .map(str::to_lowercase)
            .unwrap_or_else(|| {
                if operator {
                    self.login.config.member_user.to_lowercase()
                } else {
                    development_identity_email(&uid).unwrap_or_default()
                }
            });
        let admin = self.settings.is_admin_email(&email);
        let operator = operator || self.login.config.is_operator(&email);
        let mut authorities = vec![if admin { "A" } else { "U" }.to_owned()];
        if operator {
            authorities.push("O".into())
        }
        Principal {
            workspace: None,
            actor: AuthenticatedActor {
                user_id: uid,
                email,
                authorities,
                identity: None,
                account_credential: false,
            },
            user,
            session_id: String::new(),
            provider: String::new(),
            admin,
            operator,
            verified: false,
        }
    }
    pub async fn identify(&self, uri: &Uri, h: &HeaderMap) -> Result<Principal, StatusCode> {
        let mut p = self.account(uri, h).await?;
        if let Some(select) = self.login.workspace
            && let Some(account) = p.user.take()
        {
            let (selected, workspace) = select(self.db().clone(), account, uri.clone()).await?;
            p.user = Some(selected);
            p.workspace = workspace;
        }
        Ok(p)
    }
    async fn account(&self, uri: &Uri, h: &HeaderMap) -> Result<Principal, StatusCode> {
        let socket = crate::domain::accounts::is_socket(uri.path());
        let socket_id = if socket {
            query(uri, "sessionId")
        } else {
            None
        };
        let id = header(h, SESSION_HEADER).trim();
        let id = if id.is_empty() {
            socket_id.as_deref().unwrap_or_default().trim()
        } else {
            id
        };
        if let Some(token) = bearer_token(uri, h) {
            if self.sessions.demo {
                return Err(INVALID);
            }
            let cred = self
                .sessions
                .authenticate(&token)
                .await
                .map_err(|_| STORAGE)?
                .ok_or(INVALID)?;
            if !id.is_empty() && id != cred.session_id {
                return Err(INVALID);
            }
            let user = self.find_user(&cred.user_id).await?.ok_or(INVALID)?;
            let mut p = self.principal(Some(user), &cred.user_id, "");
            p.actor.account_credential = true;
            p.session_id = cred.session_id;
            p.verified = cred.email_verified;
            return Ok(p);
        }
        let mut p = if self.sessions.demo {
            let requested = if socket { query(uri, "userId") } else { None };
            let uid = header(h, "x-demo-user-id").trim();
            let uid = if uid.is_empty() {
                requested.as_deref().unwrap_or_default().trim()
            } else {
                uid
            };
            if uid.is_empty() {
                return Err(INVALID);
            }
            self.principal(self.find_user(uid).await?, uid, "")
        } else if self.login.config.member_fallback() {
            let uid = query(uri, "userId").unwrap_or_default();
            if uid.trim().is_empty() {
                let member = &self.login.config.member_user;
                let email = member.trim().to_lowercase();
                let mut user = self.lookup("email", &email).await?;
                if user.is_none() {
                    user = self.find_user(member).await?
                }
                self.principal(user, &stable_id(&email), &email)
            } else {
                self.principal(self.find_user(&uid).await?, &uid, "")
            }
        } else {
            return Err(INVALID);
        };
        if !self
            .sessions
            .allowed(&p.actor.user_id, id)
            .await
            .map_err(|_| STORAGE)?
        {
            return Err(INVALID);
        }
        p.session_id = id.into();
        Ok(p)
    }
    pub async fn proof(
        &self,
        uri: &Uri,
        h: &HeaderMap,
        req: &LoginRequest,
    ) -> Result<Principal, StatusCode> {
        let password = req.email.is_some() || req.password.is_some();
        let email = req.email.as_deref().unwrap_or_default();
        let secret = req.password.as_deref().unwrap_or_default();
        let provider = req.provider.as_deref().unwrap_or_default();
        if req.attempt_id.is_empty()
            || req.attempt_id.encode_utf16().count() > 128
            || provider.encode_utf16().count() > 32
            || secret.encode_utf16().count() > 512
            || email.encode_utf16().count() > 254
            || (!email.is_empty()
                && !email.split_once('@').is_some_and(|(l, r)| {
                    !l.is_empty() && !r.is_empty() && !r.contains(['@', ' ', '\r', '\n', '\t'])
                }))
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        if self.sessions.demo {
            if password {
                return Err(StatusCode::BAD_REQUEST);
            }
            let uid = header(h, "x-demo-user-id").trim();
            if uid.is_empty() {
                return Err(INVALID);
            }
            let mut p = self.principal(self.find_user(uid).await?, uid, "");
            p.provider = match provider.trim().to_lowercase().as_str() {
                v @ ("google" | "facebook" | "email" | "firebase" | "demo") => v.to_owned(),
                _ => "unknown".into(),
            };
            return Ok(p);
        }
        let config = &self.login.config;
        let (email, credential, provider) = if password {
            if !config.password_allowed(uri.scheme_str() == Some("https"), h) {
                return Err(StatusCode::UPGRADE_REQUIRED);
            }
            let subject = self.login.passwords.check(config, email, secret)?;
            (subject, None, "password")
        } else {
            if !config.firebase_enabled() {
                return Err(INVALID);
            }
            let token = bearer_token(uri, h).ok_or(INVALID)?;
            let project = self
                .login
                .firebase
                .authentication_project(self.sessions.demo)
                .await
                .map_err(|_| INVALID)?;
            let verifier = {
                let mut cache = self.login.verifier.lock().map_err(|_| INVALID)?;
                if cache.as_ref().is_none_or(|(id, _)| id != &project) {
                    *cache = Some((project.clone(), Arc::new(FirebaseVerifier::new(project))));
                }
                cache.as_ref().ok_or(INVALID)?.1.clone()
            };
            let c = verifier.verify(&token).await.map_err(|_| INVALID)?;
            let provider = if c.google_id().is_some() {
                "google"
            } else if c.facebook_id().is_some() {
                "facebook"
            } else {
                "firebase"
            };
            let email = if c.email.trim().is_empty() {
                format!("{}@firebase.local", c.uid.trim())
            } else {
                c.email.trim().to_owned()
            };
            (email.to_lowercase(), Some(c), provider)
        };
        let mut p = self.verified_user(&email, credential.as_ref()).await?;
        p.verified = credential.is_some_and(|c| c.email_verified);
        p.provider = provider.into();
        p.actor.account_credential = true;
        Ok(p)
    }
    async fn verified_user(
        &self,
        email: &str,
        c: Option<&FirebaseCredential>,
    ) -> Result<Principal, StatusCode> {
        let admin = self.settings.is_admin_email(email);
        let operator = self.login.config.is_operator(email);
        let id = stable_id(email);
        let mut user = if admin && c.is_some() {
            self.find_user(email).await?
        } else {
            None
        };
        if user.is_none() {
            user = self.lookup("email", email).await?
        }
        let mut fields = Document::new();
        if let Some(c) = c {
            let mut matched = false;
            for (k, v) in [
                ("facebookId", c.facebook_id()),
                ("googleId", c.google_id()),
                ("firebaseUid", Some(c.uid.as_str())),
            ] {
                let Some(v) = v.map(str::trim).filter(|v| !v.is_empty()) else {
                    continue;
                };
                fields.insert(k, v);
                if !matched && let Some(other) = self.lookup(k, v).await? {
                    if user.is_some()
                        && field(user.as_ref(), "userId") != field(Some(&other), "userId")
                    {
                        return Err(INVALID);
                    }
                    user = Some(other);
                    matched = true;
                }
            }
        }
        if user.is_none() {
            user = self.find_user(&id).await?
        }
        if user.is_none() && admin && !operator {
            return Ok(self.principal(None, &id, email));
        }
        if c.is_none() && !operator {
            return Err(INVALID);
        }
        let users = self.db().collection::<Document>("users");
        let u = if let Some(row) = user {
            row
        } else {
            let mut draft = new_account(
                &id,
                email,
                c.map(|v| v.name.trim()).unwrap_or_default(),
                operator,
            );
            draft.extend(fields.clone());
            match users.insert_one(&draft).await {
                Ok(_) => return Ok(self.principal(Some(draft), &id, email)),
                Err(e) if matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000) => {
                    self.find_user(&id).await?.ok_or(STORAGE)?
                }
                Err(_) => return Err(STORAGE),
            }
        };
        let mut update = Document::new();
        if c.is_none() {
            fields = doc! {"operator":true,"hostTier":"Operator","statusText":"Operator workspace","status":"A","profileStatus":"public"};
            if field(Some(&u), "name").is_empty() {
                fields.insert("name", "Operator");
            }
            if field(Some(&u), "initials").is_empty() {
                fields.insert("initials", initials(email));
            }
            if !field(Some(&u), "deletedAtIso").is_empty() {
                update.insert("$unset", doc! {"deletedAtIso":""});
            }
        } else {
            fields.insert("email", email);
        }
        let changes: Document = fields
            .into_iter()
            .filter(|(k, v)| u.get(k) != Some(v))
            .collect();
        if !changes.is_empty() {
            update.insert("$set", changes);
        }
        let row = if update.is_empty() {
            u
        } else {
            users
                .find_one_and_update(doc! {"_id":u.get("_id").ok_or(STORAGE)?}, update)
                .return_document(ReturnDocument::After)
                .await
                .map_err(|_| STORAGE)?
                .ok_or(STORAGE)?
        };
        Ok(self.principal(Some(row), &id, email))
    }
}
