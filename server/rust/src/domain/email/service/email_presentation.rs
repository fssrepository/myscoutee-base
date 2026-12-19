macro_rules! layout_template { () => {r##"<!doctype html><html><body style="margin:0;background:#f1f5fa;color:#203651;font-family:Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;background:white;border:1px solid #d9e3f0;border-radius:18px;overflow:hidden">
<tr><td style="padding:24px 28px;background:#f5f8fc;border-bottom:1px solid #d9e3f0"><img src="{}" width="64" height="64" alt="{}" style="display:block;object-fit:contain"><h2 style="margin:14px 0 0;font-size:22px">{}</h2></td></tr>
<tr><td style="padding:24px 28px;font-size:16px">{}</td></tr>
<tr><td style="padding:20px 28px;background:#f5f8fc;border-top:1px solid #d9e3f0;color:#53667d;font-size:13px;line-height:1.7">
<div>{}: {}</div><a href="{}" style="color:#285f9d">{}</a><br><a href="https://myscoutee.com" style="color:#285f9d">MyScoutee</a>
</td></tr></table></td></tr></table></body></html>
"##} }
use super::{Delivery, email_template_renderer::escape, email_unsubscribe::public_url};
use crate::domain::email::EmailSendRequest;
use crate::{common::bootstrap::Error, domain::platform::service::branding};
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

static BODY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("(?is)<body[^>]*>(.*?)</body>").unwrap());

pub fn logo_url(raw: &str) -> Result<String, Error> {
    let logo = Url::parse(&format!("{}/", public_url()?))?.join(raw)?;
    if !matches!(logo.scheme(), "http" | "https") {
        return Err("invalid email logo URL".into());
    }
    Ok(logo.to_string())
}
impl<S> Delivery<S> {
    pub(super) async fn decorate(
        &self,
        mut q: EmailSendRequest,
        link: &str,
    ) -> Result<EmailSendRequest, Error> {
        let brand = branding(&self.db).await?;
        let logo = logo_url(&brand.logo_url)?;
        let catalog = self.labels.snapshot();
        let bundle = catalog.bundle(
            q.metadata.get("locale").map(String::as_str).unwrap_or("en"),
            "en",
            "",
        );
        let label = |key: &str| {
            bundle
                .data
                .and_then(|m| m.get(key))
                .map(String::as_str)
                .unwrap_or_default()
        };
        if q.from_name.trim().is_empty() {
            q.from_name = brand.product_name.clone();
        }
        let sender = format!("{} <{}>", q.from_name, q.from_email);
        let body = if q.html_body.trim().is_empty() {
            format!(
                r#"<div style="white-space:pre-wrap;line-height:1.7">{}</div>"#,
                escape(&q.text_body)
            )
        } else if let Some(m) = BODY.captures(&q.html_body) {
            m[1].to_owned()
        } else {
            q.html_body
        };
        let from = label("email.sender");
        let action = label("email.unsubscribe.action");
        q.html_body = format!(
            layout_template!(),
            escape(&logo),
            escape(&brand.product_name),
            escape(&q.subject),
            body,
            escape(from),
            escape(&sender),
            escape(link),
            escape(action)
        );
        q.text_body = format!(
            "{}\n\n{}\n\n{from}: {sender}\n{action}: {link}\nhttps://myscoutee.com\n",
            brand.product_name, q.text_body
        );
        Ok(q)
    }
}
