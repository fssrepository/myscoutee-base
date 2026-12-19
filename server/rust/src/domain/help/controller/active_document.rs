use crate::common::bootstrap::{Databases, header};
use axum::{
    Json, Router,
    extract::{OriginalUri, Query, State},
    http::{HeaderMap, StatusCode},
    routing::get,
};
use futures_util::TryStreamExt;
use mongodb::{
    Database,
    bson::{Bson, Document, doc},
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Copy)]
pub struct Config {
    pub languages: &'static [(&'static str, &'static str)],
    pub groups: &'static [&'static str],
    pub landing: &'static [&'static str],
}

impl Config {
    pub fn language(&self, requested: &str, accept: &str) -> (&'static str, &'static str) {
        if !requested.trim().is_empty() {
            return self
                .supported_language(requested)
                .unwrap_or(("en", "English"));
        }
        for candidate in accept.split(',') {
            if let Some(entry) = self.supported_language(candidate) {
                return entry;
            }
        }
        ("en", "English")
    }
    pub fn supported_language(&self, candidate: &str) -> Option<(&'static str, &'static str)> {
        let raw = candidate.trim().to_ascii_lowercase();
        let lang = raw.split([';', '-']).next().unwrap_or_default();
        self.languages
            .iter()
            .copied()
            .find(|(code, _)| *code == lang)
    }
}

pub fn span(value: &str, id: &str) -> &'static str {
    match value.to_ascii_lowercase().as_str() {
        "span-1" | "compact" | "single" | "one" | "1" => "span-1",
        "span-2" | "wide" | "double" | "two" | "2" => "span-2",
        "span-3" | "full" | "row" | "all" | "3" => "span-3",
        _ => match id {
            "affinity-network"
            | "activity-event-entry"
            | "activity-event-actions"
            | "activity-event-hosting"
            | "activity-chat-message-window"
            | "contacts-list"
            | "contacts-card"
            | "contacts-private-methods"
            | "assets-entry"
            | "assets-card"
            | "assets-editor"
            | "assets-requests"
            | "assets-scope"
            | "event-editor-main"
            | "event-editor-subevents" => "span-2",
            _ => "span-1",
        },
    }
}

fn text<'a>(row: &'a Document, key: &str) -> &'a str {
    row.get_str(key).unwrap_or_default().trim()
}
fn default<'a>(s: &'a str, fallback: &'a str) -> &'a str {
    if s.is_empty() { fallback } else { s }
}

pub fn document_defaults(kind: &str) -> (&'static str, &'static str) {
    match kind {
        "privacy" => ("Privacy", "policy"),
        "terms" => ("Terms", "rule"),
        "explanation" => ("Explanation", "tips_and_updates"),
        _ => ("Help", "help_outline"),
    }
}
pub fn header_color(raw: &str) -> &str {
    match raw.trim() {
        c @ ("blue" | "green" | "rose" | "violet" | "slate") => c,
        _ => "amber",
    }
}
pub fn presentation(kind: &str, requested: &str) -> &'static str {
    if kind == "explanation" && requested == "tour" {
        "tour"
    } else {
        "document"
    }
}
pub fn image_urls<'a>(urls: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut images = Vec::new();
    for url in urls.map(str::trim) {
        if !url.is_empty() && !images.contains(&url) {
            images.push(url);
        }
        if images.len() == 8 {
            break;
        }
    }
    images
}
pub fn project(row: &Document, kind: &str, (lang, label): (&str, &str), key: &str) -> Value {
    let (name, icon) = document_defaults(kind);
    let color = header_color(text(row, "headerColor"));
    let presentation = presentation(kind, row.get_str("presentation").unwrap_or_default());
    let version = row.get_i32("version").unwrap_or_default();
    let mut sections = Vec::new();
    for s in row
        .get_array("sections")
        .into_iter()
        .flatten()
        .filter_map(Bson::as_document)
    {
        let id = text(s, "id");
        let images = image_urls(
            s.get_array("imageUrls")
                .into_iter()
                .flatten()
                .filter_map(Bson::as_str),
        );
        sections.push(json!({
            "id":id,"icon":default(text(s,"icon"),icon),"title":default(text(s,"title"),&format!("{name} section")),
            "blurb":text(s,"blurb"),"contentHtml":text(s,"contentHtml"),"imageUrls":images,
            "panelSpan":span(text(s,"panelSpan"),id),"optional":kind=="privacy"&&s.get_bool("optional").unwrap_or_default(),
            "guideStepId":(kind=="explanation").then(||text(s,"guideStepId"))
        }));
    }
    let id = row
        .get_object_id("_id")
        .map(|v| v.to_hex())
        .unwrap_or_else(|_| text(row, "_id").into());
    json!({"id":id,"documentKind":kind,"contextKey":key,"lang":lang,"languageLabel":label,"version":version,
        "title":default(text(row,"title"),&format!("{name} revision v{version}")),
        "summary":text(row,"summary"),"description":text(row,"description"),"headerColor":color,
        "presentation":presentation,"sections":sections,"active":row.get_bool("active").unwrap_or_default(),
        "createdAtIso":text(row,"createdDate"),"createdByUserId":text(row,"createdUser"),
        "updatedAtIso":text(row,"updatedDate"),"updatedByUserId":text(row,"updatedUser"),
        "isSystem":row.get_bool("isSystem").unwrap_or_default()})
}

pub async fn guide_field_dtos(db: &Database, key: &str) -> mongodb::error::Result<Value> {
    if key.is_empty() {
        return Ok(json!([]));
    }
    let fields: Vec<_> = db
        .collection::<Document>("helpCenterGuideFields")
        .find(doc! {"screenKey":key})
        .projection(doc! {"_id":0,"id":1,"screenKey":1,"group":1,"i18nKey":1,"order":1})
        .sort(doc! {"order":1})
        .await?
        .try_collect()
        .await?;
    Ok(json!(fields))
}

pub async fn active(
    db: &Database,
    kind: &str,
    language: (&str, &str),
    key: &str,
    group: Option<&str>,
) -> mongodb::error::Result<Value> {
    let mut state = json!({"activeRevision":null,"revisions":[],"auditTrail":[],"availableLanguages":[],"guideFields":[]});
    let scope = if kind == "privacy" { None } else { group };
    let mut filter = doc! {"documentType":kind,"baseGroupId":scope,"lang":language.0,"active":true};
    let key = if kind == "explanation" {
        key.trim()
    } else {
        ""
    };
    if kind == "explanation" {
        if key.is_empty() {
            return Ok(state);
        }
        filter.insert("contextKey", key);
        state["guideFields"] = guide_field_dtos(db, key).await?;
    }
    if let Some(doc) = db
        .collection::<Document>("helpCenterRevisions")
        .find_one(filter)
        .sort(doc! {"version":-1})
        .await?
    {
        let revision = project(&doc, kind, language, key);
        state["revisions"] = json!([revision]);
        state["activeRevision"] = revision;
    }
    Ok(state)
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Request {
    lang: String,
    session_kind: String,
    context_key: Option<String>,
    base_group_id: Option<String>,
    group_id: Option<String>,
}

async fn handler(
    State((db, config)): State<(Databases, Config)>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Query(q): Query<Request>,
) -> Result<Json<Value>, StatusCode> {
    let (kind, group) = if uri.path() == "/landing/explanation" {
        let key = q.context_key.as_deref().ok_or(StatusCode::BAD_REQUEST)?;
        if !config.landing.contains(&key) {
            return Err(StatusCode::NOT_FOUND);
        }
        ("explanation", q.group_id.as_deref())
    } else {
        (
            uri.path()
                .trim_start_matches('/')
                .trim_end_matches("/active"),
            q.base_group_id.as_deref(),
        )
    };
    let group = group.filter(|_| !config.groups.is_empty());
    if group.is_some_and(|id| !config.groups.contains(&id)) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let language = config.language(&q.lang, header(&headers, "accept-language"));
    active(
        db.select(&headers, &q.session_kind),
        kind,
        language,
        q.context_key.as_deref().unwrap_or_default(),
        group,
    )
    .await
    .map(Json)
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

pub fn routes(db: &Databases, config: Config) -> Router {
    let mut app = Router::new();
    for kind in ["help", "privacy", "terms", "explanation"] {
        app = app.route(&format!("/{kind}/active"), get(handler));
    }
    if !config.landing.is_empty() {
        app = app.route("/landing/explanation", get(handler));
    }
    app.with_state((db.clone(), config))
}
