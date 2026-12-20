from datetime import datetime, timezone

from starlette.exceptions import HTTPException

chat_actions = {
    "send": "chat.message.create",
    "edit": "chat.message.edit",
    "delete": "chat.message.delete",
    "pin": "chat.message.pin",
    "reaction": "chat.reaction.manage",
    "attachments": "chat.attachment.add",
}


async def authorize(database, key, actor, subject, resource, **facts):
    if not key or not subject or not resource:
        raise HTTPException(403)
    # Fetch only grants for this subject and the permission defined by the policy.
    stages = [
        {"$match": {"policyKey": key}},
        {"$limit": 1},
        {
            "$lookup": {
                "from": "accessGrants",
                "let": {"permission": "$permission", "type": "$resourceType"},
                "as": "grants",
                "pipeline": [
                    {
                        "$match": {
                            "resourceId": resource,
                            "subjectUserId": subject,
                            "$expr": {
                                "$and": [{"$eq": ["$permission", "$$permission"]}, {"$eq": ["$resourceType", "$$type"]}]
                            },
                        }
                    },
                    {"$project": {"effect": 1, "expiresAtIso": 1}},
                ],
            }
        },
    ]
    rows = await (await database.accessPolicyDefinitions.aggregate(stages)).to_list(1)
    if not rows:
        raise HTTPException(403)
    policy = rows[0]
    if (
        not policy.get("permission")
        or not policy.get("resourceType")
        or (policy.get("status") or "").strip().lower() in ("inactive", "disabled", "d")
    ):
        raise HTTPException(403)
    effects = set()
    ts = datetime.now(timezone.utc)
    for grant in policy["grants"]:
        expiry = grant.get("expiresAtIso")
        if expiry:
            try:
                if datetime.fromisoformat(expiry) < ts:
                    continue
            except (TypeError, ValueError):
                continue
        effects.add((grant.get("effect") or "").strip().lower())
    facts.update(
        actorMatchesSubject=actor == subject,
        actorDiffersFromSubject=bool(actor) and actor != subject,
        noExplicitDeny="deny" not in effects,
        explicitAllow="allow" in effects and "deny" not in effects,
    )
    choices = policy.get("anyOf") or []
    if (
        not all(facts.get(k) is True for k in policy.get("required") or [])
        or any(k not in facts for k in choices)
        or choices
        and not any(facts[k] for k in choices)
    ):
        raise HTTPException(403)
