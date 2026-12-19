use crate::{
    common::{bootstrap::Error, iso},
    domain::{
        accounts::{
            ActiveSession, MediaSessions, MediaToken, UserLoginAudit, UserSessionState,
            repository::queries::login_attempt,
        },
        notifications::NotificationIntent,
    },
};
use base64::{
    Engine,
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
};
use mongodb::{
    Collection, Database,
    bson::{DateTime, Document, doc, oid::ObjectId},
    error::{ErrorKind, WriteFailure},
    options::ReturnDocument,
};
use ring::{
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use serde::Serialize;
use time::{Duration, OffsetDateTime};

const TTL: Duration = Duration::hours(8);
pub struct Sessions<'a> {
    pub db: &'a Database,
    pub demo: bool,
    pub limit: i32,
}
pub struct Login {
    pub user_id: String,
    pub session_id: String,
    pub attempt_id: String,
    pub provider: String,
    pub agent: String,
    pub address: String,
    pub alert_path: String,
    pub email_verified: bool,
    pub profile: SessionProfile,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionProfile {
    pub id: String,
    pub name: String,
    pub email: String,
    pub initials: String,
    pub image_url: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSession {
    pub session_id: String,
    pub access_token: String,
    pub expires_at: String,
    pub profile: SessionProfile,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResult {
    pub accepted: bool,
    pub existing_session: bool,
    pub outcome: String,
    pub active_session_count: usize,
    pub max_active_sessions: i32,
    pub message: Option<String>,
    pub session: Option<AppSession>,
}
pub struct SessionCredential {
    pub user_id: String,
    pub session_id: String,
    pub email_verified: bool,
}
#[derive(Debug)]
pub enum LoginError {
    Invalid,
    Conflict,
    Inactive,
    Storage,
}
impl From<mongodb::error::Error> for LoginError {
    fn from(_: mongodb::error::Error) -> Self {
        Self::Storage
    }
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn hash(s: &str) -> String {
    hex::encode(digest(&SHA256, s.trim().as_bytes()))
}
fn expires_at(now: OffsetDateTime) -> DateTime {
    DateTime::from_millis((now + TTL).unix_timestamp_nanos().div_euclid(1_000_000) as i64)
}
fn duplicate(e: &mongodb::error::Error) -> bool {
    matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000)
}
fn client(agent: &str) -> (&'static str, &'static str, &'static str) {
    let ua = agent.to_ascii_lowercase();
    let has = |p: &str| ua.contains(p);
    let browser = if has("edg/") {
        "Edge"
    } else if has("firefox/") {
        "Firefox"
    } else if has("chrome/") || has("crios/") {
        "Chrome"
    } else if has("safari/") {
        "Safari"
    } else {
        "Browser"
    };
    let os = if has("android") {
        "Android"
    } else if has("iphone") || has("ipad") {
        "iOS"
    } else if has("windows") {
        "Windows"
    } else if has("mac os") || has("macintosh") {
        "macOS"
    } else if has("linux") {
        "Linux"
    } else {
        "unknown OS"
    };
    let device = if has("mobile") || has("android") || has("iphone") {
        "mobile"
    } else {
        "desktop"
    };
    (browser, os, device)
}
fn by_session(user: &str, id: &str) -> Document {
    doc! {"_id":user,"activeSessions.sessionId":id}
}
fn active<'a>(state: Option<&'a UserSessionState>, id: &str) -> Option<&'a ActiveSession> {
    state?
        .active_sessions
        .iter()
        .find(|s| s.session_id.trim() == id)
}
impl Sessions<'_> {
    fn states(&self) -> Collection<UserSessionState> {
        self.db.collection(UserSessionState::COLLECTION)
    }
    async fn state(&self, user: &str) -> mongodb::error::Result<Option<UserSessionState>> {
        self.states().find_one(doc! {"_id":user}).await
    }
    async fn admit(
        &self,
        login: &Login,
        now: OffsetDateTime,
        label: &str,
    ) -> Result<(Option<UserSessionState>, bool, bool), LoginError> {
        let c = self.states();
        let user = &login.user_id;
        let id = &login.session_id;
        let ts = iso(now);
        let key = doc! {"_id":user};
        if let Err(e)=c.update_one(key.clone(),doc!{"$setOnInsert":{"userId":user,"activeSessions":[],"createdDate":&ts,"updatedDate":&ts}}).upsert(true).await && !duplicate(&e){return Err(e.into())}
        if !self.demo {
            c.update_one(key,doc!{"$pull":{"activeSessions":{"$or":[{"accessTokenExpiresAt":{"$lte":DateTime::now()}},{"accessTokenExpiresAt":{"$exists":false}}]}}}).await?;
        }
        let current = c
            .find_one_and_update(
                by_session(user, id),
                doc! {"$set":{"activeSessions.$.lastSeenAtIso":&ts,"updatedDate":&ts}},
            )
            .return_document(ReturnDocument::After)
            .await?;
        if current.is_some() {
            return Ok((current, true, true));
        }
        let mut entry = doc! {"sessionId":id,"clientLabel":label,"provider":&login.provider,"createdAtIso":&ts,"lastSeenAtIso":&ts,"emailVerified":false};
        if !self.demo {
            entry.insert("accessTokenExpiresAt", expires_at(now));
        }
        // Admission and insertion share the same MongoDB write under concurrent logins.
        let mut query = doc! {"_id":user,"activeSessions.sessionId":{"$ne":id}};
        if self.limit > 0 {
            query.insert(
                format!("activeSessions.{}", self.limit - 1),
                doc! {"$exists":false},
            );
        }
        let state = c
            .find_one_and_update(
                query,
                doc! {"$push":{"activeSessions":entry},"$set":{"updatedDate":ts}},
            )
            .return_document(ReturnDocument::After)
            .await?;
        if state.is_some() {
            return Ok((state, true, false));
        }
        let state = self.state(user).await?;
        let existing = active(state.as_ref(), id).is_some();
        if !existing && self.limit < 0 {
            return Err(LoginError::Storage);
        }
        Ok((state, existing, existing))
    }
    pub async fn register<F, Fut>(
        &self,
        mut login: Login,
        notify: F,
    ) -> Result<LoginResult, LoginError>
    where
        F: FnOnce(String, NotificationIntent) -> Fut,
        Fut: Future<Output = Result<(), Error>>,
    {
        login.session_id = login.session_id.trim().into();
        login.attempt_id = login.attempt_id.trim().into();
        let l = &login;
        if l.user_id.is_empty() || !valid_id(&l.session_id) || !valid_id(&l.attempt_id) {
            return Err(LoginError::Invalid);
        }
        let prior = login_attempt(self.db, &l.attempt_id).await?;
        let matches = |a: &UserLoginAudit| a.user_id == l.user_id && a.session_id == l.session_id;
        let (audit, state, existing) = if let Some(prior) = prior {
            if !matches(&prior) {
                return Err(LoginError::Conflict);
            }
            (prior, self.state(&l.user_id).await?, true)
        } else {
            let now = OffsetDateTime::now_utc();
            let (browser, os, device) = client(&l.agent);
            let label = format!("{browser} on {os} {device}");
            let (state, accepted, existing) = self.admit(l, now, &label).await?;
            let mut audit = UserLoginAudit {
                id: ObjectId::new().to_hex(),
                user_id: l.user_id.clone(),
                session_id: l.session_id.clone(),
                attempt_id: l.attempt_id.clone(),
                provider: l.provider.clone(),
                outcome: if accepted {
                    "ACCEPTED"
                } else {
                    "BLOCKED_LIMIT"
                }
                .into(),
                attempted_at_iso: iso(now),
                source_address: l.address.trim().chars().take(128).collect(),
                user_agent_hash: hash(&l.agent),
                browser: browser.into(),
                operating_system: os.into(),
                device_type: device.into(),
                client_label: label,
            };
            if let Err(e) = self
                .db
                .collection::<UserLoginAudit>(UserLoginAudit::COLLECTION)
                .insert_one(&audit)
                .await
            {
                if !duplicate(&e) {
                    return Err(e.into());
                }
                audit = login_attempt(self.db, &l.attempt_id)
                    .await?
                    .filter(matches)
                    .ok_or(LoginError::Conflict)?;
            }
            if !accepted || !existing && state.as_ref().is_some_and(|s| s.active_sessions.len() > 1)
            {
                notify(
                    format!("security-login:{}", l.attempt_id),
                    l.alert(&audit, accepted),
                )
                .await
                .map_err(|_| LoginError::Storage)?;
            }
            (audit, state, existing)
        };
        let accepted = audit.outcome == "ACCEPTED";
        let session = if accepted && !self.demo {
            Some(self.issue(login).await?)
        } else {
            None
        };
        Ok(LoginResult {
            accepted,
            existing_session: existing,
            outcome: audit.outcome,
            active_session_count: state.map_or(0, |s| s.active_sessions.len()),
            max_active_sessions: self.limit,
            message: (!accepted).then(|| "The active-session limit has been reached.".into()),
            session,
        })
    }

    async fn issue(&self, l: Login) -> Result<AppSession, LoginError> {
        let mut nonce = [0u8; 32];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| LoginError::Storage)?;
        let token = format!(
            "{}.{}.{}",
            URL_SAFE_NO_PAD.encode(&l.user_id),
            URL_SAFE_NO_PAD.encode(&l.session_id),
            hex::encode(nonce)
        );
        let now = OffsetDateTime::now_utc();
        let result=self.states().update_one(by_session(&l.user_id,&l.session_id),doc!{"$set":{"activeSessions.$.accessTokenHash":hash(&token),"activeSessions.$.accessTokenExpiresAt":expires_at(now),"activeSessions.$.emailVerified":l.email_verified}}).await?;
        if result.matched_count != 1 {
            return Err(LoginError::Inactive);
        }
        Ok(AppSession {
            session_id: l.session_id,
            access_token: token,
            expires_at: iso(now + TTL),
            profile: l.profile,
        })
    }
    pub async fn authenticate(
        &self,
        token: &str,
    ) -> mongodb::error::Result<Option<SessionCredential>> {
        if self.demo {
            return Ok(None);
        }
        let Some((user, id)) = decode_session(token) else {
            return Ok(None);
        };
        let criteria = doc! {"$elemMatch":{"sessionId":&id,"accessTokenHash":hash(token),"accessTokenExpiresAt":{"$gt":DateTime::now()}}};
        let state = self
            .states()
            .find_one(doc! {"_id":&user,"activeSessions":&criteria})
            .projection(doc! {"activeSessions":criteria})
            .await?;
        Ok(active(state.as_ref(), &id).map(|a| SessionCredential {
            user_id: user,
            session_id: id,
            email_verified: a.email_verified,
        }))
    }
    pub async fn allowed(&self, user: &str, id: &str) -> mongodb::error::Result<bool> {
        let state = self.state(user).await?;
        let id = id.trim();
        Ok(state.is_none() || valid_id(id) && active(state.as_ref(), id).is_some())
    }
    pub async fn logout(&self, user: &str, profile: &str, id: &str) -> mongodb::error::Result<()> {
        let now = iso(OffsetDateTime::now_utc());
        super::account_lifecycle::record_session_action(
            self.db, profile, "logout", "session", &now,
        )
        .await?;
        let id = id.trim();
        if valid_id(id) {
            self.states()
                .update_one(
                    by_session(user, id),
                    doc! {"$pull":{"activeSessions":{"sessionId":id}},"$set":{"updatedDate":now}},
                )
                .await?;
        }
        Ok(())
    }
}
fn decode_session(token: &str) -> Option<(String, String)> {
    if token.len() > 1024 {
        return None;
    }
    let mut parts = token.split('.');
    let decode = |s: &str| {
        String::from_utf8(
            URL_SAFE_NO_PAD
                .decode(s)
                .or_else(|_| URL_SAFE.decode(s))
                .ok()?,
        )
        .ok()
        .map(|v| v.trim().to_owned())
    };
    let user = decode(parts.next()?)?;
    let id = decode(parts.next()?)?;
    let nonce = parts.next()?;
    if parts.next().is_some()
        || user.is_empty()
        || user.encode_utf16().count() > 256
        || !valid_id(&id)
        || nonce.len() != 64
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return None;
    }
    Some((user, id))
}
impl Login {
    fn alert(&self, a: &UserLoginAudit, accepted: bool) -> NotificationIntent {
        let label = &a.client_label;
        let (key, tone, body) = if accepted {
            ("new", "warning", format!("New login from {label}."))
        } else {
            (
                "blocked",
                "danger",
                format!(
                    "Blocked login attempt from {label} because the active-session limit has been reached."
                ),
            )
        };
        NotificationIntent {
            r#type: "security-login".into(),
            entity_type: "security".into(),
            entity_id: a.attempt_id.clone(),
            recipient_scope: "account".into(),
            recipient_user_ids: vec![a.user_id.clone()],
            title: "Security alert".into(),
            body,
            click_url: self.alert_path.clone(),
            tag: format!("security-login-{}", a.attempt_id),
            created_user: a.user_id.clone(),
            payload: [
                (
                    "notification_title_key".into(),
                    "notification.security.login.title".into(),
                ),
                (
                    "notification_message_key".into(),
                    format!("notification.security.login.{key}.message"),
                ),
                ("clientLabel".into(), label.clone()),
                ("loginOutcome".into(), a.outcome.clone()),
                ("loginAttemptId".into(), a.attempt_id.clone()),
                ("notification_tone".into(), tone.into()),
            ]
            .into(),
            ..Default::default()
        }
    }
}
impl MediaSessions for Sessions<'_> {
    async fn media_token(&self, user: &str, session: &str) -> Result<Option<MediaToken>, Error> {
        let state = self.state(user).await?;
        Ok(active(state.as_ref(), session).map(|a| MediaToken {
            hash: a.media_token_hash.clone(),
        }))
    }
    async fn replace_media_token(&self, user: &str, id: &str, hash: &str) -> Result<bool, Error> {
        Ok(self
            .states()
            .update_one(
                by_session(user, id),
                doc! {"$set":{"activeSessions.$.mediaTokenHash":hash}},
            )
            .await?
            .matched_count
            == 1)
    }
    async fn authenticate_media_token(
        &self,
        user: &str,
        hash: &str,
    ) -> Result<Option<String>, Error> {
        let mut active = doc! {"mediaTokenHash":hash};
        if !self.demo {
            active.insert("accessTokenExpiresAt", doc! {"$gt":DateTime::now()});
        }
        let found = self
            .states()
            .find_one(doc! {"_id":user,"activeSessions":{"$elemMatch":active}})
            .projection(doc! {"_id":1})
            .await?;
        Ok(found.map(|_| user.into()))
    }
}
