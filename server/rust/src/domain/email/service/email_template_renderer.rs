use crate::common::bootstrap::Error;
use crate::domain::email::*;
use regex::Regex;
use std::{
    collections::{BTreeMap, HashMap},
    sync::LazyLock,
};

pub type Variables = BTreeMap<String, Option<String>>;
pub trait Sending {
    fn enabled(&self) -> impl Future<Output = Result<bool, Error>> + Send;
    fn send(
        &self,
        request: EmailSendRequest,
    ) -> impl Future<Output = Result<EmailSendResult, Error>> + Send;
}
pub trait Links {
    fn base_url(&self) -> impl Future<Output = Result<Option<String>, Error>> + Send;
}
pub trait Rendering {
    fn render_text(
        &self,
        template: &str,
        variables: &Variables,
    ) -> impl Future<Output = Result<String, Error>> + Send;
}
pub struct Renderer;
impl Rendering for Renderer {
    async fn render_text(&self, template: &str, variables: &Variables) -> Result<String, Error> {
        Ok(render_text(template, variables))
    }
}
static BRACED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?-u)\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}").unwrap());
static TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"@([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*)").unwrap());
// Spring HTML escaping uses HTML 4 names and a numeric apostrophe.
static ENTITIES: LazyLock<HashMap<char, &'static str>> =
    LazyLock::new(|| serde_json::from_str(include_str!("entities.json")).unwrap());

pub fn render_subject(template: &str, variables: &Variables) -> String {
    render_text(template, variables)
}
pub fn render_text(template: &str, variables: &Variables) -> String {
    render(template, variables, false)
}
pub fn render_html(template: &str, variables: &Variables) -> String {
    render(template, variables, true)
}
fn render(template: &str, variables: &Variables, html: bool) -> String {
    if template.trim().is_empty() {
        return String::new();
    }
    let mut text = template.to_owned();
    for (pattern, at) in [(&*BRACED, false), (&*TOKEN, true)] {
        let mut out = String::new();
        let mut start = 0;
        for cap in pattern.captures_iter(&text) {
            let matched = cap.get(0).unwrap();
            if at && matched.start() > 0 {
                let prev = text.as_bytes()[matched.start() - 1];
                if prev.is_ascii_alphanumeric() || b"._%+-".contains(&prev) {
                    continue;
                }
            }
            let Some(value) = variables.get(&cap[1]) else {
                continue;
            };
            let value = value.as_deref().unwrap_or_default();
            out.push_str(&text[start..matched.start()]);
            if html {
                out.push_str(&escape(value));
            } else {
                out.push_str(value)
            }
            start = matched.end();
        }
        if start > 0 {
            out.push_str(&text[start..]);
            text = out
        }
    }
    text
}
#[test]
fn template_boundaries() {
    let key = "user".to_owned() + &".field".repeat(20000);
    let text = format!("support@domain.tld {{{{ name }}}} @unknown @{key}.");
    let values = Variables::from([
        ("domain.tld".into(), Some("bad".into())),
        ("name".into(), Some("@alias".into())),
        ("alias".into(), Some("<Á & '>".into())),
        (key, Some("Ada".into())),
    ]);
    assert_eq!(
        render_html(&text, &values),
        "support@domain.tld &lt;&Aacute; &amp; &#39;&gt; @unknown Ada."
    );
}

pub(crate) fn escape(value: &str) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        if let Some(name) = ENTITIES.get(&ch) {
            out.push_str(name)
        } else {
            out.push(ch)
        }
    }
    out
}
