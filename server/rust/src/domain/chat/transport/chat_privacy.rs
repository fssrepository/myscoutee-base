use crate::{
    common::{
        bootstrap::{Databases, Error},
        transport::{Binding, PrivacyAction},
    },
    domain::chat::service::chat_privacy as service,
};
use axum::Router;
pub const PRIVACY: Binding = Binding {
    name: "chat-privacy",
    credential: "COMMAND_TOKEN",
};
pub const PURGE_USER_CHAT_ACTIVITY: PrivacyAction = PrivacyAction {
    binding: PRIVACY,
    path: "/_internal/v1/chat/chat-privacy/purge-user-chat-activity",
    operation: "purge-user-chat-activity",
};
pub fn routes(db: &Databases) -> Result<Router, Error> {
    use crate::domain::media::{S3Store, Storage};
    let store = S3Store::from_env()?.map(std::sync::Arc::new);
    PURGE_USER_CHAT_ACTIVITY.routes(db, move |db, demo, user| {
        let store = store.clone();
        async move {
            let storage = store.as_deref().map(|store| Storage {
                store,
                demo,
                operator: false,
            });
            service::purge_user_chat_activity(&db, storage.as_ref(), &user).await
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::common::transport::{Client, MODE_HEADER, Receipt, UserCommand};
    use axum::{Json, http::HeaderMap, routing::post};
    use std::time::Duration;

    #[tokio::test]
    async fn purge_requires_selected_owner() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = Router::new().route(
            PURGE_USER_CHAT_ACTIVITY.path,
            post(
                |headers: HeaderMap, Json(q): Json<UserCommand>| async move {
                    Json(Receipt {
                        completed: q.scope.active && headers[MODE_HEADER] == q.user_id,
                    })
                },
            ),
        );
        let owner = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let timeout = Duration::from_secs(1);
        let client = Client::new(
            &format!("http://{address}"),
            "x".repeat(43),
            true,
            timeout,
            timeout,
        )
        .unwrap();
        for (demo, user) in [(false, "REAL"), (true, "DEMO")] {
            PURGE_USER_CHAT_ACTIVITY
                .run(client.for_mode(demo), None, user)
                .await
                .unwrap();
        }
        let purge = || PURGE_USER_CHAT_ACTIVITY.run(client.for_mode(true), None, "REAL");
        assert!(purge().await.is_err());
        owner.abort();
        let _ = owner.await;
        assert!(
            PURGE_USER_CHAT_ACTIVITY
                .run(client.for_mode(true), None, "DEMO")
                .await
                .is_err()
        );
    }
}
