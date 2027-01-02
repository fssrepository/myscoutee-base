use futures_util::{TryStreamExt, future::BoxFuture};
use mongodb::{
    Database,
    bson::doc,
    change_stream::event::{ChangeStreamEvent, OperationType},
    error::Result,
};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{sync::mpsc, task::JoinSet, time::Instant};

type Hook = Arc<dyn Fn() + Send + Sync>;
#[derive(Clone)]
pub struct Subscription {
    pub name: &'static str,
    pub collections: Vec<&'static str>,
    pub fields: Vec<&'static str>,
    pub before_wakeup: Option<Hook>,
    pub disconnect: Option<Hook>,
    pub run: Arc<dyn Fn() -> BoxFuture<'static, Result<Option<Instant>>> + Send + Sync>,
}
impl Subscription {
    pub fn cache<F, Fut>(name: &'static str, collections: Vec<&'static str>, refresh: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<()>> + Send + 'static,
    {
        Self {
            name,
            collections,
            fields: vec![],
            before_wakeup: None,
            disconnect: None,
            run: Arc::new(move || {
                let f = refresh();
                Box::pin(async move {
                    f.await?;
                    Ok(None)
                })
            }),
        }
    }
    fn relevant(
        collections: &[&str],
        fields: &[&str],
        event: &ChangeStreamEvent<mongodb::bson::Document>,
    ) -> bool {
        if event.operation_type != OperationType::Rename
            && let Some(collection) = event.ns.as_ref().and_then(|n| n.coll.as_deref())
            && !collections.contains(&collection)
        {
            return false;
        }
        if fields.is_empty() || event.operation_type != OperationType::Update {
            return true;
        }
        let Some(update) = &event.update_description else {
            return true;
        };
        update
            .updated_fields
            .keys()
            .chain(update.removed_fields.iter())
            .chain(update.truncated_arrays.iter().flatten().map(|a| &a.field))
            .any(|k| {
                fields.iter().any(|f| {
                    k == f || k.starts_with(&format!("{f}.")) || f.starts_with(&format!("{k}."))
                })
            })
    }
    async fn work(self, mut rx: mpsc::Receiver<()>) {
        let mut next = None;
        loop {
            tokio::select! {
            wake=rx.recv()=>{if wake.is_none(){return}
            let t=Instant::now()+Duration::from_millis(25);next=Some(next.map_or(t,|old:Instant|old.min(t)))},
            _=async{if let Some(at)=next{tokio::time::sleep_until(at).await}else{std::future::pending::<()>().await}}=>{
            next=match (self.run)().await{Ok(t)=>t,Err(_)=>{eprintln!("Mongo refresh failed for {}, retrying",self.name);Some(Instant::now()+Duration::from_secs(5))}}
            }
            }
        }
    }
}
/// The first record after opening a stream has an empty collection, so
/// consumers can discard cached subscription state after a reconnect.
#[derive(Default)]
pub struct DocumentChange {
    pub collection: String,
    pub operation: Option<OperationType>,
    pub id: Option<mongodb::bson::Bson>,
    pub timestamp: Option<mongodb::bson::Timestamp>,
    /// Projected insert or replacement. Partial updates have no saved document.
    pub snapshot: Option<mongodb::bson::Document>,
}
struct DocumentObserver {
    collections: Vec<&'static str>,
    fields: Vec<&'static str>,
    queue: mpsc::Sender<DocumentChange>,
}
#[derive(Default, Clone)]
pub struct Changes(
    Arc<Mutex<Vec<Subscription>>>,
    Arc<AtomicBool>,
    Arc<Mutex<Vec<DocumentObserver>>>,
);
impl Changes {
    #[cfg(test)]
    pub(crate) fn subscription(&self, name: &str) -> Option<Subscription> {
        self.0.lock().unwrap().iter().find(|s| s.name == name).cloned()
    }

    /// Unlike refresh wakeups, individual document writes must stay ordered.
    pub fn documents(
        &self,
        collections: Vec<&'static str>,
        fields: Vec<&'static str>,
    ) -> mpsc::Receiver<DocumentChange> {
        let mut observers = self.2.lock().unwrap();
        assert!(
            !self.1.load(Ordering::Acquire) && !collections.is_empty(),
            "invalid Mongo document subscription"
        );
        let (queue, rx) = mpsc::channel(256);
        observers.push(DocumentObserver {
            collections,
            fields,
            queue,
        });
        rx
    }

    pub fn watch(&self, sub: Subscription) {
        let mut items = self.0.lock().unwrap();
        assert!(
            !self.1.load(Ordering::Acquire)
                && !sub.collections.is_empty()
                && items.iter().all(|i| i.name != sub.name),
            "invalid Mongo change subscription: {}",
            sub.name
        );
        items.push(sub)
    }
    pub fn watch_presence<F, Fut>(
        &self,
        name: &'static str,
        collections: Vec<&'static str>,
        query: F,
    ) -> impl Fn() -> bool + Send + Sync + use<F, Fut>
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<bool>> + Send + 'static,
    {
        let active = Arc::new(AtomicBool::new(false));
        let (updated, disconnected) = (active.clone(), active.clone());
        let mut sub = Subscription::cache(name, collections, move || {
            let result = query();
            let updated = updated.clone();
            async move {
                updated.store(result.await?, Ordering::Release);
                Ok(())
            }
        });
        sub.disconnect = Some(Arc::new(move || {
            disconnected.store(false, Ordering::Release)
        }));
        self.watch(sub);
        move || active.load(Ordering::Acquire)
    }
    pub fn start(&self, db: Database) {
        if self.1.swap(true, Ordering::AcqRel) {
            return;
        }
        let items = std::mem::take(&mut *self.0.lock().unwrap());
        let observers = std::mem::take(&mut *self.2.lock().unwrap());
        if items.is_empty() && observers.is_empty() {
            return;
        }
        tokio::spawn(async move {
            loop {
                if consume(&db, &items, &observers).await.is_err() {
                    eprintln!("Mongo change reader disconnected, reconciling on reconnect")
                }
                for item in &items {
                    if let Some(cb) = &item.disconnect {
                        cb()
                    }
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
    }
}
async fn consume(
    db: &Database,
    items: &[Subscription],
    observers: &[DocumentObserver],
) -> Result<()> {
    let collections: Vec<_> = items
        .iter()
        .flat_map(|i| i.collections.iter().copied())
        .chain(observers.iter().flat_map(|o| o.collections.iter().copied()))
        .collect();
    let mut pipeline = vec![
        doc! {"$match":{"$or":[{"ns.coll":{"$in":collections}},{"operationType":{"$in":["invalidate","dropDatabase","rename"]}}]}},
    ];
    if !observers.is_empty() {
        let mut fields = doc! {"_id":1,"operationType":1,"ns":1,"documentKey":1,"clusterTime":1,"updateDescription":1,"fullDocument._id":1};
        for observer in observers {
            for field in &observer.fields {
                fields.insert(format!("fullDocument.{field}"), 1);
            }
        }
        pipeline.push(doc! {"$project":fields});
    }
    let mut stream = db
        .watch()
        .pipeline(pipeline)
        .max_await_time(Duration::from_secs(30))
        .await?;
    let mut workers = JoinSet::new();
    let mut wake = Vec::new();
    for item in items {
        let (tx, rx) = mpsc::channel(1);
        wake.push(tx);
        workers.spawn(item.clone().work(rx));
    }
    let dispatch = |event: Option<&ChangeStreamEvent<mongodb::bson::Document>>| {
        let mut affected = Vec::new();
        for (i, item) in items.iter().enumerate() {
            if event.is_none_or(|e| Subscription::relevant(&item.collections, &item.fields, e)) {
                if let Some(cb) = &item.before_wakeup {
                    cb()
                }
                affected.push(i)
            }
        }
        for i in affected {
            let _ = wake[i].try_send(());
        }
    };
    dispatch(None);
    for observer in observers {
        let _ = observer.queue.send(DocumentChange::default()).await;
    }
    let result = loop {
        match stream.try_next().await {
            Ok(Some(event)) => {
                dispatch(Some(&event));
                for observer in observers {
                    if Subscription::relevant(&observer.collections, &observer.fields, &event) {
                        let _ = observer
                            .queue
                            .send(DocumentChange {
                                collection: event
                                    .ns
                                    .as_ref()
                                    .and_then(|n| n.coll.clone())
                                    .unwrap_or_default(),
                                operation: Some(event.operation_type.clone()),
                                id: event
                                    .document_key
                                    .as_ref()
                                    .and_then(|k| k.get("_id").cloned()),
                                timestamp: event.cluster_time,
                                snapshot: if matches!(
                                    event.operation_type,
                                    OperationType::Insert | OperationType::Replace
                                ) {
                                    event.full_document.as_ref().map(|saved| {
                                        saved
                                            .iter()
                                            .filter(|(k, _)| {
                                                k.as_str() == "_id"
                                                    || observer.fields.contains(&k.as_str())
                                            })
                                            .map(|(k, v)| (k.clone(), v.clone()))
                                            .collect()
                                    })
                                } else {
                                    None
                                },
                            })
                            .await;
                    }
                }
            }
            Ok(None) => break Ok(()),
            Err(e) => break Err(e),
        }
    };
    workers.shutdown().await;
    result
}
