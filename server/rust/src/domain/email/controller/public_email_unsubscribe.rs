macro_rules! page_template { () => {r##"<!doctype html><html lang="{}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>{} · {}</title>
<style nonce="{}">
*{{box-sizing:border-box}}body{{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px 16px;background:linear-gradient(145deg,#eef8f8,#f2f0fa);color:#203651;font:16px/1.6 system-ui,sans-serif}}
main{{width:min(100%,460px);padding:32px;border:1px solid #d3e4e5;border-radius:22px;background:#fff;box-shadow:0 14px 48px #22354b12;text-align:center}}
img{{width:72px;height:72px;object-fit:contain}}h1{{font-size:24px;line-height:1.3;margin:20px 0 12px}}p{{margin:12px 0 24px;color:#52667d}}
button{{display:block;width:fit-content;max-width:100%;margin:0 auto;min-height:42px;border:0;border-radius:24px;background:#207c80;color:white;font:600 15px system-ui;cursor:pointer;padding:10px 24px}}
button:disabled{{opacity:.6;cursor:default}}button[aria-busy=true]:before{{content:"";display:inline-block;width:14px;height:14px;margin-right:10px;border:2px solid #ffffff66;border-top-color:white;border-radius:50%;animation:spin .7s linear infinite}}
a{{display:inline-block;margin-top:24px;color:#24668b;text-underline-offset:4px}}small{{display:block;color:#60758a}}a:focus-visible,button:focus-visible{{outline:3px solid #589bdf;outline-offset:4px}}
@keyframes spin{{to{{transform:rotate(360deg)}}}}@media(prefers-reduced-motion:reduce){{button[aria-busy=true]:before{{animation:none}}}}@media(max-width:380px){{main{{padding:24px 20px}}}}
</style></head><body><main>
<img src="{}" alt="{}"><small>{}</small><h1>{}</h1>
<p id="message" role="status" aria-live="polite" data-confirm="{}" data-success="{}" data-invalid="{}" data-error="{}">{}</p>
<button id="confirm" type="button" disabled aria-busy="true" data-action="{}" data-pending="{}" data-retry="{}">{}</button>
<a href="https://myscoutee.com" rel="noreferrer">{} ↗</a>
<noscript><p>{}</p></noscript></main>
<script nonce="{}">
(()=>{{'use strict';
  const token=new URLSearchParams(location.hash.slice(1)).get('token')||'';
  const button=document.getElementById('confirm'),message=document.getElementById('message');
  const endpoint=location.pathname.replace(/\/$/,'');let validated=false;
  async function request(confirm){{
    button.disabled=true;button.setAttribute('aria-busy','true');button.textContent=button.dataset.pending;
    try{{
      const response=await fetch(endpoint+(confirm?'':'/status'),{{method:'POST',credentials:'omit',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{token}}),signal:AbortSignal.timeout(10000)}});
      if(response.status===400){{message.textContent=message.dataset.invalid;button.hidden=true;return;}}
      if(!response.ok)throw Error('unavailable');
      const data=await response.json();validated=true;
      message.textContent=data.unsubscribed?message.dataset.success:message.dataset.confirm;
      button.hidden=data.unsubscribed;button.textContent=button.dataset.action;
    }}catch{{message.textContent=message.dataset.error;button.textContent=validated?button.dataset.action:button.dataset.retry;}}
    finally{{button.disabled=false;button.setAttribute('aria-busy','false');}}
  }}
  button.addEventListener('click',()=>request(validated));
  if(!/^[A-Za-z0-9_-]{{20,2048}}$/.test(token)){{message.textContent=message.dataset.invalid;button.hidden=true;button.setAttribute('aria-busy','false');}}
  else request(false);
}})();
</script></body></html>
"##} }
use crate::{
    common::bootstrap::{Databases, header, is_demo},
    domain::{
        email::service::{
            Subscriptions, email_presentation::logo_url, email_template_renderer::escape,
        },
        localization::Cache,
        platform::service::{DeploymentSecrets, branding},
    },
};
use axum::{
    Json, Router,
    extract::{OriginalUri, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Language {
    lang: String,
    session_kind: String,
}
#[derive(Deserialize)]
struct Token {
    token: String,
}
type App = (Databases, [Cache; 2]);

async fn page(
    State((db, labels)): State<App>,
    headers: HeaderMap,
    Query(query): Query<Language>,
) -> Result<Response, StatusCode> {
    let target = db.select(&headers, &query.session_kind);
    let brand = branding(target)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let logo = logo_url(&brand.logo_url).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let catalog = labels[is_demo(&headers, &query.session_kind) as usize].snapshot();
    let bundle = catalog.bundle(&query.lang, header(&headers, "accept-language"), "");
    let l = |key: &str| {
        escape(
            bundle
                .data
                .and_then(|m| m.get(&format!("email.unsubscribe.{key}")))
                .map(String::as_str)
                .unwrap_or_default(),
        )
    };
    let nonce = uuid::Uuid::new_v4().to_string();
    let product = escape(&brand.product_name);
    let html = format!(
        page_template!(),
        escape(bundle.lang),
        l("title"),
        product,
        nonce,
        escape(&logo),
        product,
        product,
        l("title"),
        l("confirm"),
        l("success"),
        l("invalid"),
        l("error"),
        l("loading"),
        l("action"),
        l("pending"),
        l("retry"),
        l("loading"),
        l("landing"),
        l("javascript"),
        nonce
    );
    let csp = format!(
        "default-src 'none'; img-src 'self' https: http:; style-src 'nonce-{nonce}'; script-src 'nonce-{nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    );
    Ok((
        [
            ("content-type", "text/html;charset=UTF-8"),
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
            ("content-security-policy", &csp),
        ],
        html,
    )
        .into_response())
}

async fn process(
    State((db, _)): State<App>,
    OriginalUri(uri): OriginalUri,
    body: Result<Json<Token>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, StatusCode> {
    let Json(request) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    let result = Subscriptions(DeploymentSecrets)
        .apply(&db, &request.token, !uri.path().ends_with("/status"))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::BAD_REQUEST)?;
    Ok((
        [("cache-control", "no-store")],
        Json(serde_json::json!({"unsubscribed":result})),
    )
        .into_response())
}
pub(super) fn routes(db: Databases, labels: [Cache; 2]) -> Router {
    let mut router = Router::new();
    for path in ["/public/email/unsubscribe", "/api/public/email/unsubscribe"] {
        router = router
            .route(path, get(page).post(process))
            .route(&format!("{path}/status"), post(process));
    }
    router.with_state((db, labels))
}
