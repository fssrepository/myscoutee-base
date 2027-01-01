use crate::common::name_uuid;
use crate::{
    common::{bootstrap::Error, iso},
    domain::accounts::{AccountDevices, HUAWEI_PLATFORM, PushDestination},
};
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
};
use time::OffsetDateTime;
pub struct Devices<'a>(pub &'a Database);

pub(super) fn destination(d: &Document) -> Result<PushDestination<'_>, &'static str> {
    PushDestination::new(
        d.get_str("firebaseToken").unwrap_or_default(),
        d.get_str("huaweiToken").unwrap_or_default(),
    )
}

impl Devices<'_> {
    // Compare the previous array on write so that a concurrent registration is
    // never erased by a stale opt-out request.
    pub(super) async fn update(
        &self,
        user: &str,
        mut change: impl FnMut(&[Bson]) -> Result<Option<Vec<Bson>>, Error> + Send,
    ) -> Result<(), Error> {
        let users = self.0.collection::<Document>("users");
        loop {
            let Some(row) = users
                .find_one(doc! {"userId":user})
                .projection(doc! {"devices":1})
                .await?
            else {
                return Ok(());
            };
            let before = row
                .get_array("devices")
                .map(Vec::as_slice)
                .unwrap_or_default();
            let Some(next) = change(before)? else {
                return Ok(());
            };
            let updated = users
                .update_one(
                    doc! {"_id":row.get("_id"),"devices":row.get("devices")},
                    doc! {"$set":{"devices":next}},
                )
                .await?;
            if updated.matched_count > 0 {
                return Ok(());
            }
        }
    }
}

impl AccountDevices for Devices<'_> {
    async fn register(
        &self,
        user: &str,
        id: &str,
        token: &str,
        platform: &str,
        enabled: Option<bool>,
    ) -> Result<(), Error> {
        let target = if platform == HUAWEI_PLATFORM {
            PushDestination::new("", token)?
        } else {
            PushDestination::new(token, "")?
        };
        let address = target.address();
        self.update(user, |before| {
            let mut at = before.len();
            for (i, row) in before.iter().enumerate() {
                let Some(device) = row.as_document() else { continue };
                if !id.is_empty() && id == device.get_str("deviceId").unwrap_or_default().trim()
                    || destination(device)?.address() == address && !address.is_empty()
                {
                    at = i;
                    break;
                }
            }
            let now = iso(OffsetDateTime::now_utc());
            let device_id = if id.is_empty() { name_uuid(&address) } else { id.to_owned() };
            let mut record = doc! {
                "deviceId":device_id, "platform":platform.trim(), "notificationsEnabled":enabled.unwrap_or(true),
                "lastRegisteredAtIso":&now, "lastSeenAtIso":&now,
            };
            record.insert(if target.huawei { "huaweiToken" } else { "firebaseToken" }, target.token);
            let mut next = before.to_vec();
            if at < next.len() {
                next[at] = record.into();
            } else {
                next.push(record.into());
            }
            Ok(Some(next))
        }).await
    }
    async fn remove(&self, user: &str, id: &str, address: &str) -> Result<(), Error> {
        self.update(user, |before| {
            let mut next = Vec::new();
            for b in before {
                let Some(d) = b.as_document() else { continue };
                if (!id.is_empty() && id != d.get_str("deviceId").unwrap_or_default().trim())
                    || (destination(d)?.address() != address && !address.is_empty())
                    || (id.is_empty() && address.is_empty())
                {
                    next.push(b.clone())
                }
            }
            Ok((before.len() != next.len()).then_some(next))
        })
        .await
    }
}
impl Devices<'_> {
    // Re-read after delivery so a provider rejection cannot delete a replacement registration.
    pub async fn remove_invalid(
        &self,
        users: &[String],
        invalid: &std::collections::HashSet<String>,
    ) -> Result<(i64, usize), Error> {
        let (mut removed, mut changed) = (0, 0);
        if invalid.is_empty() {
            return Ok((0, 0));
        }
        for user in users {
            let mut count = 0;
            self.update(user, |before| {
                let retained: Vec<_> =
                    before
                        .iter()
                        .filter(|raw| {
                            let Some(dev) = raw.as_document() else {
                                return true;
                            };
                            let Ok(target) = destination(dev) else {
                                return true;
                            };
                            !invalid.contains(&target.delivery_address(
                                dev.get_str("platform").unwrap_or_default().trim(),
                            ))
                        })
                        .cloned()
                        .collect();
                count = before.len() - retained.len();
                Ok((count > 0).then_some(retained))
            })
            .await?;
            if count > 0 {
                removed += count as i64;
                changed += 1;
            }
        }
        Ok((removed, changed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    fn owner(rows: Vec<Bson>) -> Document {
        cursor("users", vec![doc! {"_id":"owner","devices":rows}])
    }

    fn written(n: i32) -> Document {
        doc! {"ok":1,"n":n,"nModified":n}
    }

    #[tokio::test]
    async fn id_only_changes_validate_stored_addresses_and_skip_non_documents() {
        let invalid = doc! {"firebaseToken":"f","huaweiToken":"h"};
        let empty = doc! {"deviceId":"old","firebaseToken":""};
        let mongo = Mongo::new(vec![
            owner(vec![invalid.clone().into()]), owner(vec![invalid.into()]),
            owner(vec![false.into(), empty.clone().into()]), written(1),
            owner(vec![false.into(), doc! {"deviceId":"old","firebaseToken":"stored"}.into()]), written(1),
            owner(vec![empty.into()]),
        ]).await;
        let devices = Devices(&mongo.db);
        assert!(devices.register("me", "new", "", "", None).await.is_err());
        assert!(devices.remove("me", "", "hms:h").await.is_err());
        devices.register("me", "new", "", "", None).await.unwrap();
        devices.remove("me", "old", "").await.unwrap();
        devices.remove("me", "", "").await.unwrap();
        let commands = mongo.commands();
        let rows = |i: usize| commands[i].get_array("updates").unwrap()[0].as_document().unwrap()
            .get_document("u").unwrap().get_document("$set").unwrap().get_array("devices").unwrap();
        assert_eq!(rows(3).len(), 3);
        assert_eq!(rows(3)[2].as_document().unwrap().get_str("deviceId").unwrap(), "new");
        assert!(rows(5).is_empty());
    }

    #[tokio::test]
    async fn invalid_push_cleanup_rechecks_replaced_tokens_and_counts_committed_removals() {
        let old = doc! {"platform":"ios-native","firebaseToken":"old"};
        let new = doc! {"platform":"ios-native","firebaseToken":"new"};
        let disabled = doc! {"platform":"ios-native","firebaseToken":""};
        let bad = doc! {"huaweiToken":"f","firebaseToken":"f"};
        let rejected = doc! {"huaweiToken":"invalid"};
        let mongo = Mongo::new(vec![
            owner(vec![old.into()]), written(0), owner(vec![new.clone().into(), disabled.into()]),
            owner(vec![rejected.into(), new.clone().into(), bad.clone().into(), false.into()]), written(1),
        ]).await;
        let devices = Devices(&mongo.db);
        let ids = ["first".into(), "second".into()];
        assert_eq!(devices.remove_invalid(&ids, &Default::default()).await.unwrap(), (0, 0));
        let invalid = ["ios:old".into(), "hms:invalid".into()].into();
        assert_eq!(devices.remove_invalid(&ids, &invalid).await.unwrap(), (1, 1));
        let commands = mongo.commands();
        assert_eq!(commands.len(), 5);
        let update = commands[4].get_array("updates").unwrap()[0].as_document().unwrap();
        assert_eq!(update.get_document("u").unwrap(), &doc! {"$set":{"devices":[new,bad,false]}});
    }
}
