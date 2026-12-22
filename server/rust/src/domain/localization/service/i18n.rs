use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};

use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Version {
    lang: Option<String>,
    version: Option<String>,
}

#[derive(Deserialize)]
struct Message {
    lang: Option<String>,
    key: Option<String>,
    value: Option<String>,
}

#[derive(Serialize, Debug)]
pub struct Bundle<'a> {
    pub lang: &'a str,
    pub version: &'a str,
    pub data: Option<&'a HashMap<String, String>>,
}

#[derive(Default)]
pub struct Catalog(HashMap<String, (String, HashMap<String, String>)>);

fn language(raw: &str) -> String {
    raw.split([',', ';', '-'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(char::is_ascii_alphabetic)
        .collect::<String>()
        .to_ascii_lowercase()
}

impl Catalog {
    async fn load(db: &Database) -> mongodb::error::Result<Self> {
        let mut catalog = Self::default();
        let mut versions = db
            .collection::<Version>("i18n_bundles")
            .find(doc! {})
            .await?;
        while let Some(row) = versions.try_next().await? {
            let lang = language(&row.lang.unwrap_or_default());
            if !lang.is_empty() {
                let v = row.version.unwrap_or_default();
                let version = if v.trim().is_empty() { "0" } else { v.trim() };
                catalog.0.insert(lang, (version.to_owned(), HashMap::new()));
            }
        }
        let mut messages = db
            .collection::<Message>("i18n_messages")
            .find(doc! {})
            // Bound temporary BSON buffers while the previous catalog is still in use.
            .batch_size(1024)
            .await?;
        while let Some(row) = messages.try_next().await? {
            let lang = language(&row.lang.unwrap_or_default());
            if let Some((_, data)) = catalog.0.get_mut(&lang) {
                let key = row.key.unwrap_or_default();
                if !key.trim().is_empty() {
                    data.entry(key.trim().to_owned())
                        .or_insert_with(|| row.value.unwrap_or_default());
                }
            }
        }
        Ok(catalog)
    }

    pub fn message(&self, lang: &str, key: &str) -> Option<&str> {
        self.lookup(&language(lang), key)
    }
    fn lookup(&self, lang: &str, key: &str) -> Option<&str> {
        self.0
            .get(lang)
            .and_then(|v| v.1.get(key))
            .or_else(|| self.0.get("en").and_then(|v| v.1.get(key)))
            .map(String::as_str)
    }
    pub fn request_message(&self, accept: &str, key: &str) -> Option<&str> {
        self.lookup(self.bundle("", accept, "").lang, key)
            .filter(|s| !s.is_empty())
    }
    pub fn bundle(&self, requested: &str, accept: &str, current: &str) -> Bundle<'_> {
        let mut choices: Vec<_> = accept
            .split(',')
            .map(|part| {
                let mut tokens = part.split(';');
                let name = language(tokens.next().unwrap_or_default());
                let quality = tokens
                    .filter_map(|v| v.trim().strip_prefix("q="))
                    .next_back()
                    .and_then(|v| v.parse::<f64>().ok())
                    .unwrap_or(1.0);
                (name, quality)
            })
            .collect();
        choices.sort_by(|a, b| b.1.total_cmp(&a.1));
        let selected = std::iter::once(language(requested))
            .chain(choices.into_iter().map(|p| p.0))
            .find(|lang| lang == "en" || self.0.contains_key(lang))
            .unwrap_or_else(|| "en".into());
        match self.0.get_key_value(&selected) {
            Some((lang, (version, data))) => Bundle {
                lang,
                version,
                data: (version != current.trim()).then_some(data),
            },
            None => Bundle {
                lang: "en",
                version: "0",
                data: None,
            },
        }
    }
}

#[derive(Clone, Default)]
pub struct Cache(
    Arc<RwLock<Arc<Catalog>>>,
    #[cfg(feature = "transport")] Option<(Arc<crate::common::transport::Client>, bool)>,
);

impl Cache {
    #[cfg(feature = "transport")]
    pub fn consumer(client: Arc<crate::common::transport::Client>, demo: bool) -> Self {
        Self(Default::default(), Some((client, demo)))
    }
    pub async fn resolve(&self, _accept: &str) -> Result<Self, crate::common::bootstrap::Error> {
        #[cfg(feature = "transport")]
        if let Some((client, demo)) = &self.1 {
            let remote = client.for_mode(*demo);
            let previous = self.snapshot();
            let mut next = Catalog::default();
            for header in [_accept, "en"] {
                let current = previous.bundle("", header, "");
                let version = if current.data.is_some() {
                    current.version
                } else {
                    ""
                };
                let mut b =
                    crate::domain::localization::transport::bundle(&remote, "", header, version)
                        .await?;
                if b.data.is_none() && b.lang != current.lang {
                    b = crate::domain::localization::transport::bundle(&remote, "", header, "")
                        .await?;
                }
                let english = b.lang == "en";
                let data = match b.data {
                    Some(values) => values.into_iter().collect(),
                    None => previous
                        .0
                        .get(&b.lang)
                        .filter(|(v, _)| v == &b.version)
                        .map(|(_, d)| d.clone())
                        .unwrap_or_default(),
                };
                next.0.insert(b.lang, (b.version, data));
                if english {
                    break;
                }
            }
            let next = Arc::new(next);
            *self.0.write().unwrap() = next.clone();
            return Ok(Self(Arc::new(RwLock::new(next)), None));
        }
        Ok(self.clone())
    }
    pub async fn messages(&self, accept: &str) -> Self {
        self.resolve(accept).await.unwrap_or_default()
    }

    pub fn snapshot(&self) -> Arc<Catalog> {
        self.0.read().unwrap().clone()
    }

    async fn refresh(&self, db: &Database) -> mongodb::error::Result<()> {
        let catalog = Catalog::load(db).await?;
        *self.0.write().unwrap() = Arc::new(catalog);
        Ok(())
    }

    pub async fn start(
        db: Database,
        changes: &crate::common::changes::Changes,
    ) -> mongodb::error::Result<Self> {
        let cache = Self::default();
        cache.refresh(&db).await?;
        let watcher = cache.clone();
        changes.watch(crate::common::changes::Subscription::cache(
            "translations",
            vec!["i18n_messages", "i18n_bundles"],
            move || {
                let db = db.clone();
                let cache = watcher.clone();
                async move { cache.refresh(&db).await }
            },
        ));
        Ok(cache)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_language_then_weighted_header_and_full_version() {
        let catalog = Catalog(
            ["en", "hu", "de"]
                .into_iter()
                .map(|lang| (lang.into(), ("2.0.1".into(), HashMap::new())))
                .collect(),
        );
        let reply = catalog.bundle("HU-Hu", "de", "1.0.1");
        assert_eq!(reply.lang, "hu");
        assert!(reply.data.is_some());
        let reply = catalog.bundle("fr", "en;q=0.1, de-DE;q=0.9, hu;q=0.9", " 2.0.1 ");
        assert_eq!(reply.lang, "de");
        assert!(reply.data.is_none());
    }
}
