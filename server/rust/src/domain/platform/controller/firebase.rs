use crate::domain::platform::service::DeploymentSecrets;
use mongodb::bson::{self, Document};

// Only expose the Firebase client if both credentials authenticate for their own purpose.
pub(super) fn verified(f: &Document) -> Option<()> {
    for kind in ["authentication", "messaging"] {
        let envelope = bson::from_document(
            f.get_document(format!("{kind}CredentialEnvelope"))
                .ok()?
                .clone(),
        )
        .ok()?;
        DeploymentSecrets
            .verify(&format!("firebase-{kind}-credential"), &envelope)
            .ok()?;
    }
    Some(())
}
