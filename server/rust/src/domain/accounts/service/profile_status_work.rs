use crate::common::{
    bootstrap::Databases,
    changes::{Changes, Subscription},
};
use futures_util::{TryStreamExt, future::BoxFuture};
use mongodb::{
    Database,
    bson::{Document, doc},
    error::Result,
};
use std::sync::Arc;
use tokio::time::{Duration, Instant};
type Support = dyn Fn(Database, bool, Document, Document) -> BoxFuture<'static, bool> + Send + Sync;
#[derive(Clone)]
pub struct StatusObserver {
    pub changed: fn(Database, Document) -> BoxFuture<'static, Result<()>>,
    pub support: Arc<Support>,
}
pub async fn deliver_status(
    db: &Database,
    demo: bool,
    user: &Document,
    observer: Option<&StatusObserver>,
) -> bool {
    let Ok(work) = user.get_str("profileStatusWork") else {
        return true;
    };
    if let Some(observer) = observer
        && (observer.changed)(db.clone(), user.clone()).await.is_err()
    {
        eprintln!("Profile status propagation remains pending");
        return false;
    }
    let Ok(id) = user.get_str("userId") else {
        return false;
    };
    if let Ok(work) = user.get_array("profileSupportWork") {
        for raw in work {
            let (Some(message), Some(observer)) = (raw.as_document(), observer) else {
                return false;
            };
            let Ok(key) = message.get_str("id") else {
                return false;
            };
            if key.trim().is_empty()
                || !(observer.support)(db.clone(), demo, user.clone(), message.clone()).await
            {
                return false;
            }
            if db
                .collection::<Document>("users")
                .update_one(
                    doc! {"userId":id},
                    doc! {"$pull":{"profileSupportWork":{"id":key}}},
                )
                .await
                .is_err()
            {
                return false;
            }
        }
    }
    db.collection::<Document>("users")
        .update_one(
            doc! {"userId":id,"profileStatusWork":work},
            doc! {"$unset":{"profileStatusWork":1}},
        )
        .await
        .is_ok()
}
pub fn watch(databases: &Databases, observer: Option<StatusObserver>) {
    let register = |db: Database, changes: &Changes, demo: bool| {
        let observer = observer.clone();
        changes.watch(Subscription {
            name: "ProfileStatusWork",
            collections: vec!["users"],
            fields: vec!["profileStatusWork"],
            before_wakeup: None,
            disconnect: None,
            run: Arc::new(move || {
                let db = db.clone();
                let observer = observer.clone();
                Box::pin(async move {
                    let mut rows = db
                        .collection::<Document>("users")
                        .find(doc! {"profileStatusWork":{"$exists":true,"$ne":null}})
                        .limit(20)
                        .await?;
                    let mut retry = false;
                    let mut count = 0;
                    while let Some(row) = rows.try_next().await? {
                        count += 1;
                        if !deliver_status(&db, demo, &row, observer.as_ref()).await {
                            retry = true
                        }
                    }
                    Ok((retry || count == 20).then(|| Instant::now() + Duration::from_secs(10)))
                })
            }),
        })
    };
    register(databases.real.clone(), &databases.changes, false);
    if !databases.shared {
        register(databases.demo.clone(), &databases.demo_changes, true)
    }
}
