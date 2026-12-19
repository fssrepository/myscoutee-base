use crate::{
    common::parse_exact_instant,
    domain::access::{AccessGrant, AccessPolicyDefinition},
};
use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc};
use time::OffsetDateTime;

// Unknown conditions invalidate the entire policy, even in anyOf.
pub async fn allows(
    db: &Database,
    key: &str,
    actor: &str,
    subject: &str,
    resource: &str,
    facts: &[(&str, bool)],
) -> mongodb::error::Result<bool> {
    if key.is_empty() || subject.is_empty() || resource.is_empty() {
        return Ok(false);
    }
    let Some(policy) = db
        .collection::<AccessPolicyDefinition>(AccessPolicyDefinition::COLLECTION)
        .find_one(doc! {"policyKey":key})
        .await?
    else {
        return Ok(false);
    };
    if policy.permission.is_empty()
        || policy.resource_type.is_empty()
        || matches!(
            policy.status.trim().to_ascii_lowercase().as_str(),
            "inactive" | "disabled" | "d"
        )
    {
        return Ok(false);
    }
    let mut grants=db.collection::<AccessGrant>(AccessGrant::COLLECTION).find(doc!{"permission":&policy.permission,"resourceType":&policy.resource_type,"resourceId":resource,"subjectUserId":subject}).await?;
    let mut deny = false;
    let mut allow = false;
    while let Some(grant) = grants.try_next().await? {
        let expiry = grant.expires_at_iso.trim();
        if !expiry.is_empty()
            && parse_exact_instant(expiry).is_none_or(|t| t < OffsetDateTime::now_utc())
        {
            continue;
        }
        match grant.effect.trim().to_ascii_lowercase().as_str() {
            "deny" => deny = true,
            "allow" => allow = true,
            _ => {}
        }
    }
    let check = |name: &str| match name {
        "actorMatchesSubject" => Some(actor == subject),
        "actorDiffersFromSubject" => Some(!actor.is_empty() && actor != subject),
        "noExplicitDeny" => Some(!deny),
        "explicitAllow" => Some(allow && !deny),
        _ => facts.iter().find(|(k, _)| *k == name).map(|(_, v)| *v),
    };
    for name in &policy.required {
        if check(name) != Some(true) {
            return Ok(false);
        }
    }
    let mut satisfies = policy.any_of.is_empty();
    for name in &policy.any_of {
        let Some(ok) = check(name) else {
            return Ok(false);
        };
        satisfies |= ok
    }
    Ok(satisfies)
}
