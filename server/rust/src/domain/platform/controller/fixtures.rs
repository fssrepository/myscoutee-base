use crate::{common::bootstrap::Databases, mongo_test::Mongo};
use mongodb::bson::{Document, doc};

pub(super) fn deployment() -> Document {
    doc! {
        "schemaVersion": "1.6.2", "version": 1, "integration": {},
        "branding": {"productName": "Sample", "homeLabel": "Home", "revision": 0, "logoUrl": ""},
        "firebase": {"projectId": ""}, "socialLinks": [], "privacyContact": {}
    }
}

pub(super) fn databases(mongo: &Mongo) -> Databases {
    Databases {
        real: mongo.db.clone(), demo: mongo.db.clone(), shared: true,
        changes: Default::default(), demo_changes: Default::default(),
        redis: crate::common::redis::Client::new("127.0.0.1:0").unwrap(),
    }
}

pub(super) fn active_deployment() -> Document {
    let mut row = deployment();
    row.insert("firebase", doc! {
        "active": true, "projectId": "test", "revision": 1,
        "authenticationTestedRevision": 1, "messagingTestedRevision": 1,
        "authenticationCredentialEnvelope": {}, "messagingCredentialEnvelope": {},
        "publicClient": {
            "apiKey": "test", "authDomain": "test.invalid", "messagingSenderId": "test",
            "appId": "test", "vapidKey": "test"
        }
    });
    row
}

pub(super) fn with_test_key() -> bool {
    // A private child process keeps the fixture key out of concurrent tests.
    if std::env::var_os("MSC_TEST_FIREBASE_KEY").is_none() {
        let key = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(key.path(), "a".repeat(64)).unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env("MSC_TEST_FIREBASE_KEY", "1")
            .env("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key.path())
            .status().unwrap();
        assert!(status.success());
        return false;
    }

    true
}

pub(super) fn verified_deployment() -> Document {
    use crate::domain::platform::{SecretEncryption, service::DeploymentSecrets};
    use mongodb::bson::to_document;
    let mut row = active_deployment();
    for kind in ["authentication", "messaging"] {
        let purpose = format!("firebase-{kind}-credential");
        let envelope = DeploymentSecrets.encrypt(&purpose, "mock credential").unwrap();
        row.get_document_mut("firebase").unwrap()
            .insert(format!("{kind}CredentialEnvelope"), to_document(&envelope).unwrap());
    }
    row
}
