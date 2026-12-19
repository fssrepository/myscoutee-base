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
