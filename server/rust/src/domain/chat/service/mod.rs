pub mod chat_media_visibility;
pub mod contact_permission;
pub use chat_media_visibility::*;
pub use contact_permission::*;
pub mod chat_directory;
pub use chat_directory::Directory;
pub mod chat;
mod chat_access;
mod chat_membership;
pub(crate) mod chat_access_changes;
pub mod chat_call_signaling;
pub mod chat_message_mutation;
pub mod chat_messages;
pub mod chat_page;
pub mod chat_privacy;
pub mod chat_push_notification;
pub mod chat_socket;
pub mod chat_stream_publisher;
pub mod chat_web_socket_session_registry;

#[cfg(test)]
mod test_support {
    use super::chat::Chats;
    use crate::{common::redis::Client, mongo_test::Mongo};
    use mongodb::bson::{Document, doc};

    pub(super) fn updated() -> Document {
        doc! {"ok": 1, "n": 1, "nModified": 1}
    }

    pub(super) fn update(command: &Document) -> &Document {
        command.get_array("updates").unwrap()[0].as_document().unwrap()
    }

    pub(super) fn unchanged() -> Document {
        doc! {"ok":1, "n":0, "nModified":0}
    }

    pub(super) fn chats<'a>(mongo: &'a Mongo, profile: &'a Document, redis: &'a Client) -> Chats<'a> {
        Chats {
            #[cfg(feature = "transport")]
            inbox_client: None,
            notifications: Default::default(), sessions: Default::default(), firebase: false,
            demo: false, redis, db: &mongo.db, profile, presentation: Default::default(),
        }
    }
}
