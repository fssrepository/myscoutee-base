pub mod chat_devices;
pub mod chats;

#[cfg(test)]
pub(super) mod test_support {
    use crate::{
        common::redis::Client,
        domain::accounts::{AuthenticatedActor, Principal, auth::Authenticated},
        mongo_test::Mongo,
    };
    use mongodb::bson::doc;

    pub(in crate::domain::chat) fn actor(mongo: &Mongo, user: &str) -> Authenticated {
        Authenticated {
            db: mongo.db.clone(),
            principal: Principal {
                workspace: None,
                actor: AuthenticatedActor {
                    user_id: user.into(), email: String::new(), authorities: vec![],
                    identity: None, account_credential: false,
                },
                user: Some(doc! {"userId":user}), session_id: "session".into(), provider: "mock".into(),
                admin: false, operator: false, verified: true,
            },
            optional: false, demo: false, redis: Client::new("127.0.0.1:0").unwrap(),
        }
    }
}
