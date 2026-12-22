use crate::domain::accounts::{AccountLogin, auth::Authenticated, menu_counters, realtime_snapshot};
use axum::{
    Json, Router,
    extract::rejection::JsonRejection,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::Value;
use std::sync::Arc;
pub fn routes(login: Arc<AccountLogin>) -> Router {
    Router::new()
        .route("/auth/me/realtime/long-poll", post(realtime))
        .with_state(login)
}
async fn realtime(
    a: Authenticated,
    body: Result<Json<serde_json::Map<String, Value>>, JsonRejection>,
) -> Result<Response, StatusCode> {
    let _ = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    let Some(u) = a.principal.user else {
        return Ok(StatusCode::OK.into_response());
    };
    let mut out = realtime_snapshot(&u);
    let menu = menu_counters(&u);
    let support = &menu["chat"]["supportCases"];
    // Kept byte-compatible with the Java record in existing client cursors.
    out["cursor"]=format!("{}:{}:{}:UserSupportCaseCountersDto[pending={}, warned={}, picked={}, solved={}, blocked={}, all={}]:{}",
 out["userId"].as_str().unwrap_or("").replace(':',"%3A"),menu["chats"],menu["notifications"],support["pending"],support["warned"],support["picked"],support["solved"],support["blocked"],support["all"],out["profileStatus"].as_str().unwrap_or("")).into();
    out["counters"] = menu;
    Ok(Json(out).into_response())
}
