use crate::{
    common::{bootstrap::Error, distinct_ids, first_non_blank, iso, mongo_id},
    domain::{
        accounts::Recipient,
        platform::ResolvedDeploymentBranding,
        integrations::{
            RoleAttention, RoleAttentionEvents, service::integration_webhook::Webhooks,
        },
        notifications::{
            NotificationDelivery, NotificationIntent, NotificationOutboxItem, Receipt,
            repository::queries,
        },
    },
};
use futures_util::future::BoxFuture;
use mongodb::{
    Database,
    bson::{self, Bson, Document, doc, oid::ObjectId},
    options::ReturnDocument,
};
use ring::digest::{SHA256, digest};
use std::collections::{BTreeMap, HashMap, HashSet};
use time::{Duration, OffsetDateTime};

pub(crate) fn hash(s: &str) -> String {
    hex::encode(digest(&SHA256, s.trim().as_bytes()))
}
pub type Parameters =
    for<'a> fn(&'a Database, Option<&'a str>) -> BoxFuture<'a, Result<Document, Error>>;

pub(super) async fn push_settings(
    load: Option<Parameters>,
    db: &Database,
    group: Option<&str>,
) -> Result<impl Fn(&str, &str, i64, i64, i64) -> i64 + Send + Sync + use<>, Error> {
    let settings = match load {
        Some(f) => Some(f(db, group).await?),
        None => None,
    };
    Ok(
        move |key: &str, env: &str, fallback: i64, low: i64, high: i64| {
            let fallback = fallback.clamp(low, high);
            let Some(cfg) = &settings else {
                return parameter(env, fallback, low, high);
            };
            let n = match cfg.get(key) {
                Some(Bson::Int32(n)) => i64::from(*n),
                Some(Bson::Int64(n)) => *n,
                Some(Bson::Double(n)) => *n as i64,
                _ => fallback,
            };
            if (low..=high).contains(&n) {
                n
            } else {
                fallback
            }
        },
    )
}

#[derive(Default)]
pub struct Workspace {
    pub base_id: Option<String>,
    pub name: String,
}
pub type Workspaces = for<'a> fn(
    &'a Database,
    &'a [String],
) -> BoxFuture<'a, Result<HashMap<String, Workspace>, Error>>;
#[derive(Default, Clone, Copy)]
pub struct Routing {
    pub workspaces: Option<Workspaces>,
    pub parameters: Option<Parameters>,
}
#[derive(Clone, Copy)]
pub struct Outbox<'a> {
    pub routing: Routing,
    pub db: &'a Database,
    pub firebase: bool,
    pub demo: bool,
    pub group: Option<&'a str>,
}

impl NotificationDelivery for Outbox<'_> {
    async fn enqueue(&self, i: &NotificationIntent) -> Result<Option<Receipt>, Error> {
        self.by_group(None, i, &false.into()).await
    }
    async fn enqueue_once(
        &self,
        op: &str,
        i: &NotificationIntent,
    ) -> Result<Option<Receipt>, Error> {
        self.by_group(Some(op), i, &false.into()).await
    }
}

impl Outbox<'_> {
    // Route on each profile's workspace before selecting its parent account.
    pub(crate) async fn by_group(
        &self,
        op: Option<&str>,
        i: &NotificationIntent,
        account: &super::user_notification::InboxAccount,
    ) -> Result<Option<Receipt>, Error> {
        self.enqueue_in_session(op, i, account, None).await
    }

    pub(crate) async fn enqueue_in_session(
        &self,
        op: Option<&str>,
        i: &NotificationIntent,
        account: &super::user_notification::InboxAccount,
        mut session: Option<&mut mongodb::ClientSession>,
    ) -> Result<Option<Receipt>, Error> {
        if i.r#type.trim().is_empty() {
            return Ok(None);
        }
        let mut ids = distinct_ids(i.recipient_user_ids.iter().map(String::as_str));
        let targeted = !ids.is_empty();
        let sender = first_non_blank([
            i.payload
                .get("senderUserId")
                .map(String::as_str)
                .unwrap_or_default(),
            i.payload
                .get("actorUserId")
                .map(String::as_str)
                .unwrap_or_default(),
            &i.created_user,
        ])
        .unwrap_or_default();
        let mut profiles = account.delivery_profiles(self.db, &mut ids, sender).await?;
        if targeted && ids.is_empty() {
            return Ok(None);
        }
        let mut spaces = HashMap::new();
        if let Some(lookup) = self.routing.workspaces {
            let keys = distinct_ids(profiles.values().map(|u| u.workspace_group_id.as_str()));
            if !keys.is_empty() {
                spaces = lookup(self.db, &keys).await?;
            }
        }
        let mut groups = Vec::new();
        let mut recipients: HashMap<Option<String>, Vec<String>> = HashMap::new();
        for id in ids {
            let group = if self.routing.workspaces.is_some() {
                profiles
                    .get(&id)
                    .and_then(|u| spaces.get(u.workspace_group_id.as_str()))
                    .and_then(|s| s.base_id.clone())
            } else {
                self.group.map(str::to_owned)
            };
            if !recipients.contains_key(&group) {
                groups.push(group.clone())
            }
            recipients.entry(group).or_default().push(id);
        }
        if groups.is_empty() {
            groups.push(self.group.map(str::to_owned))
        }
        let mut first = None;
        for group in groups {
            let scoped = Outbox {
                group: group.as_deref(),
                ..*self
            };
            let key = op.map(|op| {
                let scoped = group
                    .as_ref()
                    .map(|g| format!("{g}:{op}"))
                    .unwrap_or_else(|| op.to_owned());
                format!("operation:{}", hash(&scoped))
            });
            let receipt = scoped
                .store(
                    key,
                    i,
                    recipients.remove(&group).unwrap_or_default(),
                    &mut profiles,
                    &spaces,
                    account,
                    session.as_deref_mut(),
                )
                .await?;
            if first.is_none() {
                first = receipt
            }
        }
        Ok(first)
    }
}

fn delivery_devices(user: Option<&Recipient>, firebase: bool, huawei: bool) -> Document {
    let mut devices = Document::new();
    if let Some(u) = user {
        each_address(u, |id, address| {
            let id = id.trim();
            let is_huawei = address.starts_with("hms:");
            if !id.is_empty() && if is_huawei { huawei } else { firebase } {
                devices.insert(id, hash(address));
            }
        });
    }
    devices
}

pub(super) fn each_address(u: &Recipient, mut visit: impl FnMut(&str, &str)) {
    if u.has_delivery_location {
        for d in &u.devices {
            if d.enabled && !d.token.is_empty() {
                visit(&d.device_id, &d.token);
            }
        }
    }
}

pub(super) fn parameter(key: &str, fallback: i64, low: i64, high: i64) -> i64 {
    std::env::var(format!("MYSCOUTEE_NOTIFICATIONS_{key}"))
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|n| (low..=high).contains(n))
        .unwrap_or(fallback)
}

type Payload = BTreeMap<String, String>;
fn threshold(p: &Payload, key: &str, fallback: i64) -> usize {
    p.get(key)
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(fallback)
        .max(1) as usize
}
fn value<'a>(p: &'a Payload, key: &str) -> &'a str {
    p.get(key).map(|s| s.trim()).unwrap_or_default()
}

pub(crate) fn notification_query(encoded: String) -> String {
    encoded.replace('*', "%2A").replace("%7E", "~")
}

fn saved_branding(payload: &Payload) -> Option<ResolvedDeploymentBranding> {
    let field = |key: &str, legacy: &str| {
        let current = payload.get(key);
        let old = payload.get(legacy);
        current.or(old)?;
        Some(first_non_blank(current.into_iter().chain(old).map(String::as_str)).unwrap_or_default().to_owned())
    };
    let revision = field("productBrandingRevision", "product_branding_revision")?.parse::<i64>().ok()?;
    if revision < 0 {
        return None;
    }
    Some(ResolvedDeploymentBranding {
        product_name: field("productName", "product_name")?,
        // An explicitly empty logo is part of the snapshot.
        logo_url: field("productLogoUrl", "product_logo_url")?,
        revision,
    })
}

impl Outbox<'_> {
    async fn payload(&self, i: &NotificationIntent) -> Result<Payload, Error> {
        let brand = match saved_branding(&i.payload) {
            Some(brand) => brand,
            None => crate::domain::platform::service::branding(self.db).await?,
        };
        let product = brand.product_name.as_str();
        let logo = brand.logo_url.as_str();
        let revision = brand.revision;
        let mut p: Payload = i
            .payload
            .iter()
            .filter(|(k, _)| !k.trim().is_empty())
            .map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned()))
            .collect();
        let kind = i
            .r#type
            .to_ascii_lowercase()
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        for k in ["title", "message"] {
            p.entry(format!("notification_{k}_key"))
                .or_insert_with(|| format!("notification.kind.{kind}.{k}"));
        }
        let icon = |s: &str| match s.trim_start_matches('/').to_ascii_lowercase().as_str() {
            "" | "assets/logo/heart.webp" | "assets/logo/heart.png" => logo.to_owned(),
            _ => s.to_owned(),
        };
        p.insert("productName".into(), product.to_owned());
        p.insert("productLogoUrl".into(), logo.to_owned());
        p.insert("productBrandingRevision".into(), revision.to_string());
        for (k, v) in [
            ("type", i.r#type.as_str()),
            ("entityType", &i.entity_type),
            ("entityId", &i.entity_id),
            ("recipientScope", &i.recipient_scope),
            ("title", &i.title),
            ("body", &i.body),
            ("url", &i.click_url),
            ("tag", &i.tag),
            ("icon", &i.icon_url),
            ("badge", &i.badge_url),
        ] {
            let fallback = match k {
                "title" => product,
                "url" => "/game",
                "tag" => i.r#type.as_str(),
                _ => "",
            };
            let text = first_non_blank([v, value(&p, k), fallback]).unwrap_or_default();
            let text = if k == "icon" || k == "badge" {
                icon(text)
            } else {
                text.to_owned()
            };
            if text.is_empty() {
                p.remove(k);
            } else {
                p.insert(k.into(), text);
            }
        }
        Ok(p)
    }

    async fn store(
        &self,
        operation: Option<String>,
        i: &NotificationIntent,
        mut ids: Vec<String>,
        profiles: &mut HashMap<String, Recipient>,
        spaces: &HashMap<String, Workspace>,
        account: &super::user_notification::InboxAccount,
        mut session: Option<&mut mongodb::ClientSession>,
    ) -> Result<Option<Receipt>, Error> {
        if session.is_some() && (operation.is_none() || i.entity_type != "contact") {
            return Err("only unique contact notifications share a chat transaction".into());
        }
        if operation.is_some() && ids.is_empty() {
            return Ok(None);
        }
        let mut payload = self.payload(i).await?;
        let get = push_settings(self.routing.parameters, self.db, self.group).await?;
        let mut groups = HashSet::new();
        let mut missing = Vec::new();
        for id in &mut ids {
            if let Some(user) = profiles.get(id) {
                let group = user.workspace_group_id.as_str();
                if !group.is_empty() {
                    groups.insert(group.to_owned());
                }
                let account = user.account_user_id.as_str();
                if !account.is_empty() {
                    *id = account.to_owned();
                    if !profiles.contains_key(account) {
                        missing.push(account.to_owned())
                    }
                }
            }
        }
        if groups.len() == 1 {
            let group = groups.into_iter().next().unwrap();
            payload.insert("workspaceGroupId".into(), group.clone());
            if let Some(space) = spaces.get(&group)
                && !space.name.is_empty()
            {
                payload.insert("workspaceGroupName".into(), space.name.clone());
            }
            let raw = value(&payload, "url");
            if crate::common::valid_percent_escapes(raw) {
                let (link, fragment) = raw.split_at(raw.find('#').unwrap_or(raw.len()));
                let (path, query) = link.split_once('?').unwrap_or((link, ""));
                let mut pairs = url::form_urlencoded::parse(query.as_bytes())
                    .filter(|(k, _)| k != "workspaceGroupId")
                    .collect::<Vec<_>>();
                pairs.push(("workspaceGroupId".into(), group.into()));
                pairs.sort_by(|a, b| a.0.cmp(&b.0));
                let q = notification_query(url::form_urlencoded::Serializer::new(String::new())
                    .extend_pairs(pairs)
                    .finish());
                payload.insert("url".into(), format!("{path}?{q}{fragment}"));
            }
        }
        ids = distinct_ids(ids.iter().map(String::as_str));
        if !missing.is_empty() {
            let missing = distinct_ids(missing.iter().map(String::as_str));
            profiles.extend(account.recipients(self.db, &missing).await?)
        }
        let scope = first_non_blank([i.recipient_scope.as_str(), "users"]).unwrap_or("users");
        let multicast = threshold(
            &payload,
            "multicastThreshold",
            get("multicastThreshold", "MULTICAST_THRESHOLD", 3, 1, 1000),
        );
        let mut strategy = if ids.len() >= multicast {
            "multicast"
        } else {
            "direct"
        };
        let topic = scope
            .strip_prefix("topic:")
            .unwrap_or_else(|| value(&payload, "topicName"))
            .trim();
        let stable = scope.starts_with("topic:")
            || value(&payload, "stableTopic").eq_ignore_ascii_case("true")
            || ["platform-", "admin-", "global-"]
                .iter()
                .any(|k| topic.starts_with(k));
        if !topic.is_empty()
            && stable
            && (ids.is_empty()
                || ids.len()
                    >= threshold(
                        &payload,
                        "topicThreshold",
                        get("topicThreshold", "TOPIC_THRESHOLD", 1000, 1, 1000000),
                    ))
        {
            strategy = "topic"
        } else if ids.is_empty() {
            return Ok(None);
        }
        let lines = payload
            .iter()
            .map(|(k, v)| format!("{k}={}", v.trim()))
            .collect::<Vec<_>>()
            .join("\n");
        let digest = hash(&lines);
        let instant = OffsetDateTime::now_utc();
        let now = iso(instant);
        let mut key = uuid::Uuid::new_v4().to_string();
        let mut id = ObjectId::new().to_hex();
        let mut existing = None;
        let collapse = if let Some(op) = operation.as_ref() {
            key = op.clone();
            id = op.clone();
            op.clone()
        } else {
            let mut collapse = [
                i.r#type.as_str(),
                first_non_blank([i.entity_type.as_str(), "none"]).unwrap(),
                first_non_blank([i.entity_id.as_str(), "none"]).unwrap(),
                scope,
                &digest,
            ]
            .join(":");
            if let Some(group) = self.group {
                collapse = format!("{group}:{collapse}")
            }
            let start = iso(instant
                - Duration::seconds(get(
                    "collapseWindowSeconds",
                    "COLLAPSE_WINDOW_SECONDS",
                    300,
                    0,
                    86400,
                )));
            if let Some(old) =
                queries::collapsed_since(self.db, &collapse, &["pending".to_owned()], &start)
                    .await?
            {
                existing = Some(old);
            }
            collapse
        };
        let huawei = strategy != "topic" && super::huawei_push_delivery::configured(self.demo);
        let mut snapshot = Document::new();
        for recipient in &ids {
            snapshot.insert(
                recipient,
                delivery_devices(
                    profiles.get(recipient),
                    self.firebase && strategy != "topic",
                    huawei,
                ),
            );
        }
        let mut row = doc! {"syncKey":key,"notificationType":&i.r#type,"entityType":&i.entity_type,"entityId":&i.entity_id,"recipientScope":scope,"deliveryStrategy":strategy,"firebaseDeliveryRequested":self.firebase||huawei,
        "title":value(&payload,"title"),"body":value(&payload,"body"),"clickUrl":value(&payload,"url"),"iconUrl":value(&payload,"icon"),"badgeUrl":value(&payload,"badge"),"tag":value(&payload,"tag"),
        "payload":bson::to_document(&payload)?,"payloadHash":digest,"collapseKey":collapse,"status":"pending","pendingCounterTracked":true,"retryCount":0,"nextRetryAt":&now,"tokenSuccessCount":0,"tokenFailureCount":0,"createdDate":&now,"createdUser":&i.created_user};
        if let Some(group) = self.group {
            row.insert("baseGroupId", group);
        }
        if strategy == "topic" {
            row.insert("topicName", topic);
        }
        let outbox = self
            .db
            .collection::<NotificationOutboxItem>(NotificationOutboxItem::COLLECTION);
        let mut saved = None;
        if let Some(existing) = existing {
            let next = if existing.next_retry_at.is_empty() {
                &now
            } else {
                &existing.next_retry_at
            };
            let mut set = doc! {"updatedDate":&now,"updatedUser":{"$literal":&i.created_user},"pendingCounterTracked":true,
            "nextRetryAt":next,"recipientUserIds":{"$setUnion":[{"$ifNull":["$recipientUserIds",[]]},{"$literal":&ids}]}};
            if existing.firebase_delivery_requested.is_some() {
                // Preserve prior device decisions, including an explicit empty snapshot.
                let mut additional = snapshot.clone();
                for user in &existing.recipient_user_ids {
                    additional.remove(user);
                }
                set.insert("firebaseDevices",doc!{"$mergeObjects":[{"$literal":additional},{"$ifNull":["$firebaseDevices",{}]}]});
            }
            let mut update = vec![doc! {"$set":set}];
            if existing.delivery_strategy != "topic" {
                update.push(doc!{"$set":{"deliveryStrategy":{"$cond":[{"$gte":[{"$size":"$recipientUserIds"},multicast as i64]},"multicast","direct"]}}});
            }
            saved = outbox
                .find_one_and_update(
                    doc! {"_id":mongo_id::value(&existing.id),"status":"pending"},
                    update,
                )
                .return_document(ReturnDocument::After)
                .await?;
        }
        let saved = if let Some(row) = saved {
            row
        } else {
            // A concurrent claim closes the old delivery to new recipients.
            row.insert("recipientUserIds", ids);
            row.insert("firebaseDevices", snapshot);
            row.insert("updatedDate", &now);
            row.insert("updatedUser", &i.created_user);
            let filter = doc! {"_id":mongo_id::value(&id)};
            let write = outbox
                .find_one_and_update(filter.clone(), doc! {"$setOnInsert":row})
                .upsert(true)
                .return_document(ReturnDocument::After);
            if let Some(tx) = session.as_deref_mut() {
                write.session(tx).await?
            } else {
                match write.await {
                    Ok(row) => row,
                    Err(e) if crate::common::duplicate_key(&e) => outbox.find_one(filter).await?,
                    Err(e) => return Err(e.into())
                }
            }.ok_or("missing outbox receipt")?
        };
        if session.is_none() {
            let _ = self.refresh_pending(&now).await;
        }
        self.materialize(&saved, &now, account, session).await?;
        if matches!(saved.entity_type.as_str(), "app-admin" | "operator") {
            Webhooks {
                db: self.db,
                product: self.routing.workspaces.is_some(),
            }
            .enqueue_role_attention(&RoleAttention {
                id: saved.id.clone(),
                entity_type: saved.entity_type,
                notification_type: saved.notification_type,
                recipient_user_ids: saved.recipient_user_ids,
            })
            .await?;
        }
        Ok(Some(Receipt {
            id: saved.id,
            sync_key: saved.sync_key,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    #[tokio::test]
    async fn targeted_alerts_with_no_allowed_recipients_never_fall_back_to_topics() {
        let users = cursor("users", vec![
            doc!{"userId":"a","blockedUserIds":["b"]}, doc!{"userId":"b"},
            doc!{"userId":"c","blockedUserIds":["a"]},
        ]);
        let mongo = Mongo::new(vec![users.clone(), users]).await;
        let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: false, demo: false, group: None };
        let mut intent = NotificationIntent {
            r#type: "news".into(), recipient_scope: "topic:news".into(), created_user: "a".into(),
            recipient_user_ids: vec![" b ".into(), "c".into(), "b".into()], ..Default::default()
        };
        assert!(queue.enqueue(&intent).await.unwrap().is_none());
        assert!(queue.enqueue_once("op", &intent).await.unwrap().is_none());
        intent.r#type = " ".into();
        assert!(queue.enqueue(&intent).await.unwrap().is_none());
        assert!(queue.enqueue_once("op", &intent).await.unwrap().is_none());
        let commands = mongo.commands();
        assert_eq!(commands.len(), 2);
        for command in commands {
            assert_eq!(command.get_document("filter").unwrap(), &doc!{"userId":{"$in":["b","c","a"]}});
        }
    }

    fn branding() -> Document {
        cursor("deploymentConfigurations", vec![doc!{"branding":{"productName":" Demo ","logoUrl":" /logo ","revision":3}}])
    }

    #[tokio::test]
    async fn complete_branding_snapshots_do_not_reload_or_restore_a_cleared_logo() {
        let mongo = Mongo::new(vec![]).await;
        let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: false, demo: false, group: None };
        for (name, logo, revision, saved) in [
            ("productName", "productLogoUrl", "productBrandingRevision", "/saved"),
            ("product_name", "product_logo_url", "product_branding_revision", "/old"),
            ("productName", "productLogoUrl", "productBrandingRevision", ""),
        ] {
            let request = NotificationIntent {
                r#type: "news".into(), icon_url: "/assets/logo/heart.webp".into(),
                badge_url: "/assets/logo/heart.png".into(),
                payload: Payload::from([(name.into(), " Saved ".into()), (logo.into(), saved.into()),
                    (revision.into(), " 0 ".into())]), ..Default::default()
            };
            let payload = queue.payload(&request).await.unwrap();
            assert_eq!(payload["title"], "Saved");
            assert_eq!(payload["productName"], "Saved");
            assert_eq!(payload["productBrandingRevision"], "0");
            assert_eq!(payload["productLogoUrl"], saved);
            for k in ["icon", "badge"] {
                assert_eq!(payload.get(k).map(String::as_str), (!saved.is_empty()).then_some(saved));
            }
        }
        assert!(mongo.commands().is_empty());
    }

    #[tokio::test]
    async fn incomplete_branding_and_invalid_revisions_resolve_once() {
        for (omit, revision) in [
            ("productLogoUrl", "1"), ("productName", "1"), ("productBrandingRevision", "1"),
            ("", "-1"), ("", "9223372036854775808"),
        ] {
            let mongo = Mongo::new(vec![branding()]).await;
            let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: false, demo: false, group: None };
            let mut payload = Payload::from([("productName".into(), "Old".into()), ("productLogoUrl".into(), "/old".into()),
                ("productBrandingRevision".into(), revision.into())]);
            payload.remove(omit);
            let request = NotificationIntent { r#type: "news".into(), icon_url: "/custom".into(), payload, ..Default::default() };
            let payload = queue.payload(&request).await.unwrap();
            assert_eq!(payload["productName"], "Demo");
            assert_eq!(payload["productLogoUrl"], "/logo");
            assert_eq!(payload["productBrandingRevision"], "3");
            assert_eq!(payload["icon"], "/custom");
            assert_eq!(payload["badge"], "/logo");
            assert_eq!(mongo.commands().len(), 1);
        }
    }

    fn queued(id: &str) -> Document {
        doc!{"ok":1, "value":{"_id":id,"syncKey":"sync"}}
    }

    fn pending() -> [Document; 2] {
        [cursor("notificationOutbox", vec![doc!{"n":1}]), doc!{"ok":1,"n":1,"nModified":1}]
    }

    fn inserted(command: &Document) -> &Document {
        command.get_document("update").unwrap().get_document("$setOnInsert").unwrap()
    }

    #[tokio::test]
    async fn topic_routing_requires_stability_and_honors_both_thresholds() {
        for (scope, topic, stable, n, expected) in [
            ("topic: news ", "ignored", "", 0, "topic"),
            ("", "platform-news", "", 0, "topic"),
            ("", "admin-news", "", 0, "topic"),
            ("", "global-news", "", 0, "topic"),
            ("", "news", "TRUE", 2, "topic"),
            ("", "news", "true", 1, "direct"),
            ("", "news", "", 0, ""),
            ("topic: ", "", "", 0, ""),
            ("", "news", "false", 2, "multicast"),
        ] {
            let mut replies = Vec::new();
            if n > 0 {
                replies.push(cursor("users", vec![]));
            }
            replies.push(branding());
            if !expected.is_empty() {
                replies.extend([cursor("notificationOutbox", vec![]), queued("saved")]);
                replies.extend(pending());
            }
            let mongo = Mongo::new(replies).await;
            let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: true, demo: false, group: None };
            let request = NotificationIntent {
                r#type: "news".into(), recipient_scope: scope.into(), icon_url: " /icon ".into(),
                recipient_user_ids: (0..n).map(|i| i.to_string()).collect(),
                payload: Payload::from([("topicName".into(), topic.into()), ("stableTopic".into(), stable.into()),
                    ("topicThreshold".into(), "2".into()), ("multicastThreshold".into(), "2".into()),
                    (" ".into(), "drop".into()), (" badge ".into(), " /custom ".into())]),
                ..Default::default()
            };
            let result = queue.enqueue(&request).await.unwrap();
            let commands = mongo.commands();
            if expected.is_empty() {
                assert!(result.is_none());
                assert_eq!(commands.len(), 1);
                continue;
            }
            assert_eq!(result.unwrap().id, "saved");
            let row = inserted(&commands[2 + usize::from(n > 0)]);
            assert_eq!(row.get_str("deliveryStrategy").unwrap(), expected);
            assert_eq!(row.get_str("badgeUrl").unwrap(), "/custom");
            assert_eq!(row.get_str("iconUrl").unwrap(), "/icon");
            assert!(!row.get_document("payload").unwrap().contains_key(""));
            if expected == "topic" {
                assert_eq!(row.get_str("topicName").unwrap(), if scope.is_empty() { topic } else { "news" });
            } else {
                assert!(!row.contains_key("topicName"));
            }
        }
    }

    #[tokio::test]
    async fn insert_race_reads_the_same_operation_but_other_failures_stop_before_the_inbox() {
        let request = NotificationIntent {
            r#type: "alert".into(), recipient_user_ids: vec!["a".into()], ..Default::default()
        };
        for code in [11000, 13] {
            let mut replies = vec![cursor("users", vec![]), branding(), doc!{"ok":0,"code":code,"errmsg":"write"}];
            if code == 11000 {
                replies.push(cursor("notificationOutbox", vec![doc!{"_id":"saved","syncKey":"prior"}]));
                replies.extend(pending());
            }
            let mongo = Mongo::new(replies).await;
            let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: true, demo: false, group: None };
            let result = queue.enqueue_once("op", &request).await;
            let commands = mongo.commands();
            if code == 11000 {
                assert_eq!(result.unwrap().unwrap().sync_key, "prior");
                assert_eq!(commands[2].get_document("query").unwrap(), commands[3].get_document("filter").unwrap());
            } else {
                assert!(result.is_err());
                assert_eq!(commands.len(), 3);
            }
        }
    }

    #[tokio::test]
    async fn only_contact_receipts_join_the_transaction_and_the_worker_owns_pending_counts() {
        let mongo = Mongo::new(vec![cursor("users", vec![]), cursor("users", vec![]),
            cursor("users", vec![]), branding(), queued("saved"), doc!{"ok":1}]).await;
        let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: false, demo: true, group: None };
        let mut tx = mongo.db.client().start_session().await.unwrap();
        tx.start_transaction().await.unwrap();
        let account = false.into();
        let mut request = NotificationIntent { r#type: "invite".into(), ..Default::default() };
        assert!(queue.enqueue_once("op", &request).await.unwrap().is_none());
        request.recipient_user_ids.push("peer".into());
        assert!(queue.enqueue_in_session(None, &request, &account, Some(&mut tx)).await.is_err());
        assert!(queue.enqueue_in_session(Some("op"), &request, &account, Some(&mut tx)).await.is_err());
        request.entity_type = "contact".into();
        let receipt = queue.enqueue_in_session(Some("op"), &request, &account, Some(&mut tx)).await.unwrap();
        assert_eq!(receipt.unwrap().id, "saved");
        tx.commit_transaction().await.unwrap();
        let commands = mongo.commands();
        assert_eq!(commands.len(), 6);
        assert!(commands[4].get_bool("startTransaction").unwrap());
        assert_eq!(commands[4].get("lsid"), commands[5].get("lsid"));
        assert!(commands[5].contains_key("commitTransaction"));
    }

    #[tokio::test]
    async fn group_parameters_reject_out_of_range_values_and_missing_workspace_names() {
        let mut replies = vec![cursor("users", vec![doc!{"userId":"a","workspaceGroupId":"team"}]), branding(), queued("ok")];
        replies.extend(pending());
        let mongo = Mongo::new(replies).await;
        let routing = Routing {
            workspaces: Some(|_, _| Box::pin(async { Ok(HashMap::from([("team".into(), Workspace::default())])) })),
            parameters: Some(|_, _| Box::pin(async { Ok(doc!{"count":3, "delay":4.0, "invalid":51}) })),
        };
        let get = push_settings(routing.parameters, &mongo.db, None).await.unwrap();
        for (field, value) in [("count",3),("delay",4),("invalid",2),("missing",2)] {
            assert_eq!(get(field, "unused", 2, 1, 50), value);
        }
        let queue = Outbox { db: &mongo.db, routing, firebase: false, demo: false, group: None };
        let request = NotificationIntent {
            r#type: "news".into(), recipient_user_ids: vec!["a".into()], ..Default::default()
        };
        assert_eq!(queue.enqueue_once("op", &request).await.unwrap().unwrap().id, "ok");
        let commands = mongo.commands();
        let payload = inserted(&commands[2]).get_document("payload").unwrap();
        assert_eq!(payload.get_str("workspaceGroupId").unwrap(), "team");
        assert!(!payload.contains_key("workspaceGroupName"));
    }

    #[tokio::test]
    async fn pending_merge_preserves_decisions_and_retries_and_handles_lost_claims() {
        let retry = "2026-03-04T10:00:00Z";
        for outcome in ["old", "new", "error", "topic"] {
            let users = ["first", "second"].into_iter().map(|id| doc!{"userId":id,
                "locationCoordinates":{"latitude":1,"longitude":2},
                "devices":[{"deviceId":"phone","firebaseToken":id,"notificationsEnabled":true}]}).collect();
            let mut row = doc!{"_id":"old","recipientUserIds":["first"]};
            if outcome == "topic" {
                row.insert("deliveryStrategy", "topic");
            } else {
                row.insert("firebaseDeliveryRequested", true);
                row.insert("nextRetryAt", retry);
            }
            let mut replies = vec![cursor("users", users), branding(), cursor("notificationOutbox", vec![row])];
            match outcome {
                "new" => replies.extend([doc!{"ok":1,"value":null}, queued("new")]),
                "error" => replies.push(doc!{"ok":0,"code":2,"errmsg":"offline"}),
                _ => replies.push(queued(outcome)),
            }
            if outcome != "error" {
                replies.extend(pending());
            }
            let mongo = Mongo::new(replies).await;
            let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: true, demo: false, group: Some("g") };
            let request = NotificationIntent { r#type: "alert".into(), created_user: "$actor".into(),
                recipient_user_ids: vec!["first".into(), "second".into()],
                payload: Payload::from([("multicastThreshold".into(), "4".into())]), ..Default::default() };
            let result = queue.enqueue(&request).await;
            let commands = mongo.commands();
            if outcome == "error" {
                assert!(result.is_err());
                assert_eq!(commands.len(), 4);
                continue;
            }
            assert_eq!(result.unwrap().unwrap().id, outcome);
            assert!(commands[2].get_document("filter").unwrap().get_str("collapseKey").unwrap().starts_with("g:alert:none:none:users:"));
            assert_eq!(commands[2].get_document("sort").unwrap(), &doc!{"createdDate":1});
            assert_eq!(commands[3].get_document("query").unwrap(), &doc!{"_id":"old","status":"pending"});
            let steps = commands[3].get_array("update").unwrap();
            let set = steps[0].as_document().unwrap().get_document("$set").unwrap();
            assert_eq!(set.get_document("updatedUser").unwrap(), &doc!{"$literal":"$actor"});
            if outcome == "topic" {
                assert_eq!(steps.len(), 1);
                assert!(!set.contains_key("firebaseDevices"));
                assert_eq!(set.get_str("nextRetryAt"), set.get_str("updatedDate"));
                continue;
            }
            assert_eq!(set.get_str("nextRetryAt").unwrap(), retry);
            let additional = &set.get_document("firebaseDevices").unwrap().get_array("$mergeObjects").unwrap()[0];
            assert_eq!(additional, &Bson::Document(doc!{"$literal":{"second":{"phone":hash("second")}}}));
            assert_eq!(steps[1].as_document().unwrap(), &doc!{"$set":{"deliveryStrategy":{
                "$cond":[{"$gte":[{"$size":"$recipientUserIds"},4i64]},"multicast","direct"]}}});
            if outcome == "new" {
                let fresh = inserted(&commands[4]).get_document("firebaseDevices").unwrap();
                assert_eq!(fresh.get_document("first").unwrap(), &doc!{"phone":hash("first")});
            }
        }
    }

    #[tokio::test]
    async fn role_publication_prefers_operator_scope_and_skips_workspace_profiles() {
        use super::super::role_notification_publisher::{RoleEvent, RolePublisher};
        use crate::domain::platform::{Runtime, Settings};
        let settings = cursor("appSettings", vec![doc!{"adminAccessEnabled":true, "adminEmails":["admin@test","both@test"]}]);
        let roles = cursor("users", vec![doc!{}, doc!{"userId":"child","workspaceGroupId":"team","operator":true},
            doc!{"userId":"both","email":"both@test","operator":true}, doc!{"userId":"admin","email":"admin@test"},
            doc!{"userId":"missing"}, doc!{"userId":"former","email":"former@test"}]);
        let failure = doc!{"ok":0,"code":13,"errmsg":"denied"};
        let mut replies = vec![settings, roles.clone()];
        for user in ["both", "admin"] {
            replies.push(cursor("users", vec![doc!{"userId":user}]));
            replies.push(branding());
            replies.push(queued(user));
            replies.extend(pending());
        }
        let former = cursor("users", vec![doc!{"userId":"former","email":"former@test"}]);
        replies.extend([failure.clone(), roles.clone(), failure, former.clone(), former]);
        let mongo = Mongo::new(replies).await;
        let settings = Settings::start(mongo.db.clone(), &Default::default()).await;
        let mut config = Runtime::load();
        config.operator_user = " BOTH@test ".into();
        config.bootstrap_email = "root@test".into();
        let publisher = RolePublisher {
            outbox: Outbox { db: &mongo.db, demo: true, firebase: false, group: None, routing: Default::default() },
            config: &config, settings: &settings,
        };
        let release = || RoleEvent {
            kind: "release-available", id: "v2", operators: true, admins: true, operator_target: "updates",
            parameters: BTreeMap::from([("version".into(), "2".into())]), ..Default::default()
        };
        publisher.publish(RoleEvent { id: " ", ..release() }).await.unwrap();
        publisher.publish(release()).await.unwrap();
        assert!(publisher.publish(release()).await.is_err());
        assert!(publisher.publish(release()).await.is_err());
        publisher.publish(RoleEvent { admins: false, ..release() }).await.unwrap();
        publisher.publish(RoleEvent { operators: false, ..release() }).await.unwrap();
        let commands = mongo.commands();
        let emails = |i: usize| commands[i].get_document("filter").unwrap().get_document("email").unwrap().get_array("$in").unwrap();
        assert_eq!(emails(1).len(), 3);
        assert!(emails(15).contains(&Bson::String("root@test".into())));
        assert!(!emails(16).contains(&Bson::String("root@test".into())));
        for (index, user, scope, path) in [(4, "both", "app-admin:operator", "/operator?notificationTarget=updates"),
            (9, "admin", "app-admin", "/admin")] {
            let cmd = &commands[index];
            let key = format!("operation:{}", hash(&format!("role:release-available:v2:{user}")));
            assert_eq!(cmd.get_document("query").unwrap(), &doc!{"_id":key});
            let row = inserted(cmd);
            assert_eq!(row.get_str("recipientScope").unwrap(), scope);
            assert_eq!(row.get_str("clickUrl").unwrap(), path);
            let payload = row.get_document("payload").unwrap();
            assert_eq!(payload.get_str("version").unwrap(), "2");
            assert_eq!(payload.get_str("notification_tone").unwrap(), "info");
            assert_eq!(payload.get_str("productLogoUrl").unwrap(), "/logo");
            assert_eq!(payload.contains_key("roleTarget"), user == "both");
        }
    }

    #[tokio::test]
    async fn workspace_and_default_groups_keep_distinct_receipts_and_invalid_links() {
        let users = cursor("users", vec![doc!{"userId":"one","workspaceGroupId":"space"}, doc!{"userId":"two"}]);
        let mut replies = vec![users, branding(), queued("first")];
        replies.extend(pending());
        replies.extend([branding(), queued("second")]);
        replies.extend(pending());
        let mongo = Mongo::new(replies).await;
        let routing = Routing {
            workspaces: Some(|_, keys| {
                assert_eq!(keys, ["space"]);
                Box::pin(async { Ok(HashMap::from([("space".into(), Workspace {
                    base_id: Some("group".into()), ..Default::default()
                })])) })
            }), ..Default::default()
        };
        let queue = Outbox { db: &mongo.db, routing, demo: true, firebase: false, group: None };
        let mut request = NotificationIntent { r#type: "alert".into(), created_user: "one".into(),
            recipient_user_ids: vec!["one".into(), "two".into()], click_url: "%zz".into(), ..Default::default() };
        assert_eq!(queue.enqueue_once("op", &request).await.unwrap().unwrap().id, "first");
        request.recipient_user_ids.clear();
        assert!(queue.enqueue_once("op", &request).await.unwrap().is_none());
        let commands = mongo.commands();
        for (index, op) in [(2, "group:op"), (6, "op")] {
            assert_eq!(commands[index].get_document("query").unwrap(), &doc!{"_id":format!("operation:{}", hash(op))});
            assert_eq!(inserted(&commands[index]).get_str("clickUrl").unwrap(), "%zz");
        }
    }

    #[tokio::test]
    async fn already_loaded_parent_is_reused_and_an_unresolved_workspace_keeps_its_id() {
        let users = cursor("users", vec![doc!{"userId":"child","workspaceGroupId":"a +~*","accountUserId":"parent"},
            doc!{"userId":"parent"}]);
        let mut replies = vec![users, branding(), doc!{"ok":1,"value":{"_id":"saved","entityType":"operator"}}];
        replies.extend(pending());
        let mongo = Mongo::new(replies).await;
        let routing = Routing { workspaces: Some(|_, _| Box::pin(async { Ok(HashMap::new()) })), ..Default::default() };
        let queue = Outbox { db: &mongo.db, routing, demo: false, firebase: true, group: None };
        let request = NotificationIntent { r#type: "release-available".into(), entity_type: "operator".into(),
            recipient_user_ids: vec!["child".into(), "parent".into()], click_url: "/game#part".into(), ..Default::default() };
        assert_eq!(queue.enqueue_once("op", &request).await.unwrap().unwrap().id, "saved");
        let commands = mongo.commands();
        let row = inserted(&commands[2]);
        assert_eq!(row.get_str("clickUrl").unwrap(), "/game?workspaceGroupId=a+%2B~%2A#part");
        assert_eq!(row.get_array("recipientUserIds").unwrap(), &[Bson::String("parent".into())]);
    }

    #[tokio::test]
    async fn workspace_is_selected_before_resolving_the_parent_and_device_snapshot() {
        let profiles = cursor("users", vec![doc!{"userId":"child","workspaceGroupId":"team +","accountUserId":"parent"}]);
        let parent = cursor("users", vec![doc!{"userId":"parent","locationCoordinates":{"latitude":1,"longitude":2},
            "devices":[{"deviceId":"phone","firebaseToken":"valid","notificationsEnabled":true}]}]);
        let mut replies = vec![profiles, branding(), parent, queued("saved")];
        replies.extend(pending());
        let mongo = Mongo::new(replies).await;
        let routing = Routing {
            workspaces: Some(|_, keys| {
                assert_eq!(keys, ["team +"]);
                Box::pin(async { Ok(HashMap::from([("team +".into(), Workspace {
                    base_id: Some("base".into()), name: "Team".into()
                })])) })
            }),
            parameters: Some(|_, group| {
                assert_eq!(group, Some("base"));
                Box::pin(async { Ok(doc!{"multicastThreshold":5i64}) })
            }),
        };
        let queue = Outbox { db: &mongo.db, routing, firebase: true, demo: false, group: None };
        let intent = NotificationIntent {
            r#type: "chat-message".into(), recipient_user_ids: vec!["child".into(), "child".into()],
            click_url: "/game?chatId=room%2B&workspaceGroupId=old#message".into(),
            icon_url: "/assets/logo/heart.png".into(), payload: BTreeMap::from([
                ("multicastThreshold".into(), "1".into()), ("notification_title_key".into(),"custom".into())
            ]), ..Default::default()
        };
        let receipt = queue.enqueue_once("op", &intent).await.unwrap().unwrap();
        assert_eq!(receipt.id, "saved");
        assert_eq!(receipt.sync_key, "sync");
        let commands = mongo.commands();
        let write = &commands[3];
        let op = format!("operation:{}", hash("base:op"));
        assert_eq!(write.get_document("query").unwrap(), &doc!{"_id":&op});
        let row = inserted(write);
        assert_eq!(row.get_str("syncKey").unwrap(), op);
        assert_eq!(row.get_str("baseGroupId").unwrap(), "base");
        assert_eq!(row.get_str("deliveryStrategy").unwrap(), "multicast");
        assert_eq!(row.get_array("recipientUserIds").unwrap(), &vec![Bson::String("parent".into())]);
        assert_eq!(row.get_document("firebaseDevices").unwrap(), &doc!{"parent":{"phone":hash("valid")}});
        let payload = row.get_document("payload").unwrap();
        for (key, value) in [("workspaceGroupId","team +"), ("workspaceGroupName","Team"), ("productName","Demo"),
            ("notification_title_key","custom"), ("notification_message_key","notification.kind.chat-message.message"),
            ("icon","/logo"), ("url","/game?chatId=room%2B&workspaceGroupId=team+%2B#message")] {
            assert_eq!(payload.get_str(key).unwrap(), value, "{key}");
        }
        assert_eq!(row.get_str("clickUrl"), payload.get_str("url"));
        assert!(!intent.payload.contains_key("workspaceGroupId"));
        assert_eq!(intent.recipient_user_ids, ["child", "child"]);
    }

    #[tokio::test]
    async fn multiple_workspaces_keep_a_single_parent_without_choosing_one_workspace() {
        let profiles = cursor("users", vec![
            doc!{"userId":"child","workspaceGroupId":"first","accountUserId":"parent"},
            doc!{"userId":"sibling","workspaceGroupId":"second","accountUserId":"parent"},
        ]);
        let mut replies = vec![profiles, branding(), cursor("users", vec![]), queued("saved")];
        replies.extend(pending());
        let mongo = Mongo::new(replies).await;
        let queue = Outbox { db: &mongo.db, routing: Default::default(), firebase: false, demo: false, group: None };
        let intent = NotificationIntent {
            r#type: "contact-chat-requested".into(), recipient_user_ids: vec!["child".into(), "sibling".into()],
            ..Default::default()
        };
        queue.enqueue_once("op", &intent).await.unwrap().unwrap();
        let commands = mongo.commands();
        assert_eq!(commands[2].get_document("filter").unwrap(), &doc!{"userId":{"$in":["parent"]}});
        let row = inserted(&commands[3]);
        assert_eq!(row.get_array("recipientUserIds").unwrap(), &vec![Bson::String("parent".into())]);
        assert!(!row.get_document("payload").unwrap().contains_key("workspaceGroupId"));
        assert_eq!(row.get_str("clickUrl").unwrap(), "/game");
    }

    #[test]
    fn snapshots_only_include_registered_devices_for_enabled_providers() {
        let device = |id: &str, token: &str| crate::domain::accounts::Device {
            device_id: id.into(), token: token.into(), enabled: true,
        };
        let user = Recipient { has_delivery_location: true,
            devices: vec![device("0", "hms:one"), device("web", "two"), device(" ", "unused"),
                device("ios", "ios:native"), device("empty", "")], ..Default::default() };
        assert_eq!(delivery_devices(Some(&user), false, true), doc!{"0":hash("hms:one")});
        assert_eq!(delivery_devices(Some(&user), true, false), doc!{"web":hash("two"),"ios":hash("ios:native")});
        assert!(delivery_devices(Some(&user), false, false).is_empty());
        assert!(delivery_devices(None, true, true).is_empty());
    }

    #[test]
    fn device_snapshot() {
        let mut profile = doc! {"locationCoordinates":{"latitude":48.12,"longitude":17.10},"devices":[
        {"deviceId":"phone","platform":"ios-native","firebaseToken":"sample-registration","notificationsEnabled":true},
        {"deviceId":"muted","firebaseToken":"must-not-be-saved","notificationsEnabled":false},
        {"deviceId":"other","huaweiToken":"other-provider","notificationsEnabled":true}
        ]};
        let got = delivery_devices(
            Some(&crate::domain::accounts::repository::notification_profiles::recipient(&profile)),
            true,
            false,
        );
        assert_eq!(got.len(), 1);
        assert_eq!(
            got.get_str("phone").unwrap(),
            "7b3a42c8356020f6ca71599a21d3c37987cb179e9b5415eca8aeb92cd12dfc9a"
        );
        profile.remove("locationCoordinates");
        assert!(
            delivery_devices(
                Some(
                    &crate::domain::accounts::repository::notification_profiles::recipient(
                        &profile
                    )
                ),
                true,
                true
            )
            .is_empty()
        );
    }
}
