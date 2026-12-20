<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
const CHAT_ACTIONS = [
    "send" => "chat.message.create",
    "edit" => "chat.message.edit",
    "delete" => "chat.message.delete",
    "pin" => "chat.message.pin",
    "reaction" => "chat.reaction.manage",
    "attachments" => "chat.attachment.add",
];

function requirePermission(
    Database $db,
    string $key,
    string $actor,
    string $subject,
    string $resource,
    array $facts = [],
): void {
    if ($key === "" || $subject === "" || $resource === "") {
        reject(403);
    }
    $match = [
        "resourceId" => $resource,
        "subjectUserId" => $subject,
        '$expr' => ['$and' => [['$eq' => ['$permission', '$$permission']], ['$eq' => ['$resourceType', '$$type']]]],
    ];
    $grants = [
        "from" => "accessGrants",
        "let" => ["permission" => '$permission', "type" => '$resourceType'],
        "as" => "grants",
        "pipeline" => [['$match' => $match], ['$project' => ["effect" => 1, "expiresAtIso" => 1]]],
    ];
    $policy =
        $db->accessPolicyDefinitions
            ->aggregate([['$match' => ["policyKey" => $key]], ['$limit' => 1], ['$lookup' => $grants]])
            ->toArray()[0] ?? null;
    if (
        empty($policy["permission"]) ||
        empty($policy["resourceType"]) ||
        in_array(strtolower(text($policy, "status")), ["inactive", "disabled", "d"], true)
    ) {
        reject(403);
    }
    $effects = [];
    $now = new \DateTimeImmutable();
    foreach ($policy["grants"] as $grant) {
        $expiry = text($grant, "expiresAtIso");
        if ($expiry !== "") {
            if (!preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/D', $expiry)) {
                continue;
            }
            try {
                if (new \DateTimeImmutable($expiry) < $now) {
                    continue;
                }
            } catch (\DateMalformedStringException) {
                continue;
            }
        }
        $effects[strtolower(text($grant, "effect"))] = true;
    }
    $checks =
        [
            "actorMatchesSubject" => $actor === $subject,
            "actorDiffersFromSubject" => $actor !== "" && $actor !== $subject,
            "noExplicitDeny" => !isset($effects["deny"]),
            "explicitAllow" => isset($effects["allow"]) && !isset($effects["deny"]),
        ] + $facts;
    foreach ($policy["required"] ?? [] as $name) {
        if (($checks[$name] ?? false) !== true) {
            reject(403);
        }
    }
    $ok = empty($policy["anyOf"]);
    foreach ($policy["anyOf"] ?? [] as $name) {
        if (!isset($checks[$name])) {
            reject(403);
        }
        $ok = $ok || $checks[$name];
    }
    if (!$ok) {
        reject(403);
    }
}
