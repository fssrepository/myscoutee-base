<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\BSON\UTCDateTime;
use MongoDB\Operation\FindOneAndUpdate;
function retentionDays(): int
{
    $days = getenv("USERS_ACCOUNT_PURGE_WINDOW_DAYS");
    return is_string($days) && is_numeric($days) ? min(365, max(1, (int) $days)) : 30;
}
function erasure(): array
{
    static $policy;
    return $policy ??= json_decode(
        file_get_contents(dirname(__DIR__, 3) . "/resources/accounts/erasure.json"),
        true,
        flags: JSON_THROW_ON_ERROR,
    );
}
function enqueueErasure(Database $db, string $uid, array $refs, float $at): void
{
    $keys = [];
    $owner = mediaSegment($uid);
    if (!$owner) {
        return;
    }
    foreach ($refs as $ref) {
        if (!is_string($ref) || !preg_match('~/media/(private|public)$~', parse_url($ref, PHP_URL_PATH) ?: "")) {
            continue;
        }
        parse_str(parse_url($ref, PHP_URL_QUERY) ?: "", $query);
        $key = text($query, "key");
        $parts = explode("/", preg_replace("~^(public/demo|private)/~", "", $key));
        if (
            count($parts) < 3 ||
            $parts[1] !== $owner ||
            !in_array($parts[0], ["images", "audio", "voice", "documents"], true)
        ) {
            continue;
        }
        validateKey($key);
        if ($parts[0] === "images" && in_array(end($parts), erasure()["variants"], true)) {
            foreach (erasure()["variants"] as $variant) {
                $keys[dirname($key) . "/" . $variant] = true;
            }
        } else {
            $keys[$key] = true;
        }
    }
    $date = new UTCDateTime((int) ($at * 1000));
    $operations = [];
    foreach (array_keys($keys) as $key) {
        $operations[] = [
            "updateOne" => [
                ["_id" => md5("null\n" . $key)],
                [
                    '$setOnInsert' => [
                        "key" => $key,
                        "baseGroupId" => null,
                        "status" => "pending",
                        "attempts" => 0,
                        "createdAt" => $date,
                        "nextAttemptAt" => $date,
                    ],
                ],
                ["upsert" => true],
            ],
        ];
    }
    if ($operations) {
        $db->mediaDeletions->bulkWrite($operations, ["ordered" => false]);
    }
}
function accountFields(array $fields, string $uid): array
{
    return ['$or' => array_map(fn($field) => [$field => $uid], $fields)];
}
function redactReplies(object $rows, array $msg): void
{
    if (text($msg, "id") !== "") {
        $rows->updateMany(
            ["chatId" => $msg["chatId"], "replyTo.id" => $msg["id"]],
            ['$set' => erasure()["deletedQuote"], '$unset' => ["replyTo.senderId" => "", "replyTo.subjectUserId" => ""]],
        );
    }
}

const HIDDEN_CHAT_PREVIEW = [
    '$set' => ["lastMessage" => "Message unavailable", "lastSenderId" => ""],
    '$unset' => ["lastSubjectUserId" => ""],
];

function purgeChats(Database $db, string $uid, float $at): void
{
    $uid = trim($uid);
    if ($uid === "") return;
    $rows = $db->chatMessages;
    $owned = $db->chats->distinct("id", accountFields(["ownerUserId", "memberIds", "lastSenderId", "lastSubjectUserId"], $uid));
    $activity = $rows->distinct("chatId", accountFields(
        ["messageSenderUserIds", "messageReadByUserIds", "messageReactionUserIds", "pollVoterUserIds"], $uid,
    ));
    $ids = [];
    foreach (array_merge($owned, $activity) as $value) {
        if (is_string($value) && trim($value) !== "") $ids[trim($value)] = trim($value);
    }
    foreach (
        $rows->find(
            ["senderAvatar.id" => $uid],
            ["projection" => ["attachments" => 1, "id" => 1, "chatId" => 1, "deletedAtIso" => 1]],
        )
        as $msg
    ) {
        $refs = [];
        foreach ($msg["attachments"] ?? [] as $a) {
            $refs[] = $a["url"] ?? null;
            $refs[] = $a["previewUrl"] ?? null;
        }
        enqueueErasure($db, $uid, $refs, $at);
        $deleted = erasure()["deletedMessage"];
        if (empty($msg["deletedAtIso"])) {
            $deleted += ["deletedAtIso" => jobStamp($at), "deletedByUserId" => $uid];
        }
        $rows->updateOne(["_id" => $msg["_id"], "senderAvatar.id" => $uid], ['$set' => $deleted]);
        redactReplies($rows, $msg);
    }
    foreach ($rows->find(["pollVoterUserIds" => $uid], ["projection" => ["attachments" => 1]]) as $msg) {
        $items = $msg["attachments"] ?? [];
        $items = array_map(fn($item) => removePollVotes($item, fn($voter) => $voter === $uid), $items);
        if (
            !$rows
                ->updateOne(
                    ["_id" => $msg["_id"], "attachments" => $msg["attachments"] ?? null],
                    ['$set' => ["attachments" => $items], '$pull' => ["pollVoterUserIds" => $uid]],
                )
                ->getMatchedCount()
        ) {
            throw new \RuntimeException("poll changed");
        }
    }
    $rows->updateMany(
        accountFields(["messageReadByUserIds", "messageReactionUserIds", "readBy.id", "reactions.userId"], $uid),
        [
            '$pull' => [
                "messageReadByUserIds" => $uid,
                "messageReactionUserIds" => $uid,
                "readBy" => ["id" => $uid],
                "reactions" => ["userId" => $uid],
            ],
        ],
    );
    $rows->updateMany(["pinnedByUserId" => $uid], ['$set' => ["pinnedByUserId" => "", "pinnedAtIso" => ""]]);
    $rows->updateMany(
        ["deletedByUserId" => $uid],
        ['$set' => ["deletedByName" => erasure()["deletedMessage"]["deletedByName"]]],
    );
    $db->chats->updateMany(["memberIds" => $uid], ['$pull' => ["memberIds" => $uid]]);
    foreach ($ids as $id) {
        $latest = $rows->findOne(["chatId" => $id], ["sort" => MESSAGE_ORDER]);
        $fields = messagePreview($latest ?? []);
        unset($fields["dateIso"]);
        $db->chats->updateMany(["id" => $id, "archivedAtIso" => null], ['$set' => $fields]);
        $db->chats->updateMany(
            ["id" => $id, "archivedAtIso" => ['$ne' => null]] + accountFields(["lastSenderId", "lastSubjectUserId"], $uid),
            HIDDEN_CHAT_PREVIEW,
        );
    }
}
function cleanAccount(Database $db, array $u, float $at): void
{
    $uid = $u["userId"];
    $rules = erasure();
    enqueueErasure($db, $uid, $u["images"] ?? [], $at);
    purgeChats($db, $uid, $at);
    foreach ($rules["remove"] as $name => $fields) {
        $db->$name->deleteMany(accountFields($fields, $uid));
    }
    foreach ($rules["anonymize"] as $name => $fields) {
        foreach ($fields as $field) {
            $db->$name->updateMany([$field => $uid], ['$set' => [$field => "deleted-user"]]);
        }
    }
    $rules["redactedNotification"]["payload"] = new \stdClass();
    $db->userNotifications->updateMany(accountFields($rules["senderFields"], $uid), [
        '$set' => $rules["redactedNotification"],
    ]);
}
function purgeAccounts(Database $db, bool $demo, float $at): int
{
    $ts = jobStamp($at);
    $jobs = $db->accountPurgeJobs;
    $count = 0;
    $due = [
        "baseGroupId" => null,
        '$or' => [
            ["status" => "pending"],
            ["status" => "failed", "nextRetryAtIso" => ['$lte' => $ts]],
            ["status" => "running", "lockedUntilIso" => ['$lte' => $ts]],
        ],
    ];
    $scope = [
        "profileStatus" => ['$in' => ["deleted", "onboarding"]],
        "deletedAtIso" => ['$gt' => "", '$lte' => jobStamp($at - retentionDays() * 86400)],
    ];
    foreach ($db->users->find($scope, ["projection" => ["userId" => 1]]) as $user) {
        $uid = text($user, "userId");
        if (!$uid) {
            continue;
        }
        $jobs->updateOne(
            ["userId" => $uid],
            [
                '$setOnInsert' => [
                    "baseGroupId" => null,
                    "userHash" => hash("sha256", "account-purge:" . $uid),
                    "status" => "pending",
                    "stage" => "queued",
                    "retryCount" => 0,
                    "createdDate" => $ts,
                    "updatedDate" => $ts,
                ],
            ],
            ["upsert" => true],
        );
    }
    foreach ($jobs->find($due) as $p) {
        $uid = text($p, "userId");
        if (!$uid || !empty($p["ownedEventIds"]) || !empty($p["ownedAssetIds"])) {
            continue;
        }
        $key = ["_id" => $p["_id"], "userId" => $uid];
        $lease = ["status" => "running", "lockedUntilIso" => jobStamp(microtime(true) + 1800)];
        $owner = $key + $lease;
        $job = $jobs->findOneAndUpdate(
            $due + $key,
            [
                '$set' => $lease + [
                    "startedAtIso" => $p["startedAtIso"] ?? $ts,
                    "stage" => "start",
                    "updatedDate" => $ts,
                ],
                '$unset' => ["nextRetryAtIso" => "", "lastError" => ""],
            ],
            ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
        );
        if (!$job) {
            continue;
        }
        try {
            $u = $db->users->findOne(
                ["userId" => $uid],
                [
                    "projection" => [
                        "userId" => 1,
                        "profileStatus" => 1,
                        "deletedAtIso" => 1,
                        "images" => 1,
                        "accountPurgePendingCounterTracked" => 1,
                    ],
                ],
            );
            if ($u) {
                $match = [
                    "_id" => $u["_id"],
                    "userId" => $uid,
                    "profileStatus" => $u["profileStatus"] ?? null,
                    "deletedAtIso" => $u["deletedAtIso"] ?? null,
                ];
                if (!$db->users->findOne(['$and' => [$scope, $match]], ["projection" => ["_id" => 1]])) {
                    $jobs->updateOne($owner, [
                        '$set' => ["status" => "pending", "stage" => "queued"],
                        '$unset' => ["lockedUntilIso" => ""],
                    ]);
                    continue;
                }
                cleanAccount($db, $u, $at);
                if (!$db->users->deleteOne($match)->getDeletedCount()) {
                    throw new \RuntimeException("account changed");
                }
                if (!empty($u["accountPurgePendingCounterTracked"])) {
                    adjustPending($db, -1, $ts);
                }
                $count++;
            }
            $finish = now();
            $jobs->updateOne($owner, [
                '$set' => [
                    "status" => "completed",
                    "stage" => "completed",
                    "ownedEventIds" => [],
                    "ownedAssetIds" => [],
                    "completedAtIso" => $finish,
                    "updatedDate" => $finish,
                ],
                '$unset' => ["userId" => "", "lockedUntilIso" => "", "nextRetryAtIso" => "", "lastError" => ""],
            ]);
        } catch (\Throwable $error) {
            $retry = ($job["retryCount"] ?? 0) + 1;
            $jobs->updateOne($owner, [
                '$set' => [
                    "status" => "failed",
                    "retryCount" => $retry,
                    "nextRetryAtIso" => jobStamp(microtime(true) + min(1440, 15 << min($retry - 1, 7)) * 60),
                    "lastError" => $error::class,
                    "updatedDate" => now(),
                ],
                '$unset' => ["lockedUntilIso" => ""],
            ]);
        }
    }
    return $count;
}
