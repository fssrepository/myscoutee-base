<?php
declare(strict_types=1);
namespace MyScoutee;

use MongoDB\Database;
use MongoDB\Operation\FindOneAndUpdate;
use function MongoDB\with_transaction;

const ACCESS_FIELDS = PROFILE_FIELDS + ["accountUserId" => 1, "workspaceGroupId" => 1, "deletedAtIso" => 1, "blockedUserIds" => 1, "city" => 1];

function chatMessageTime(string $sent): string
{
    return gmdate("g:i A", strtotime($sent));
}

function chatOwnerKey(string $owner, string $id): array
{
    return ["_id" => "chat-owner-copy:" . uuid($owner . "|" . $id)];
}

function profileStrings(mixed $values): array
{
    $ids = [];
    if (!is_array($values)) {
        return [];
    }
    foreach ($values as $id) {
        if (is_string($id) && trim($id) !== "") {
            $ids[] = trim($id);
        }
    }
    return $ids;
}

function blockedIds(array $user): array
{
    return profileStrings($user["blockedUserIds"] ?? null);
}

function availablePeer(?array $owner, ?array $peer, ?array $excluded = null): bool
{
    return $owner && $peer && text($peer, "deletedAtIso") === "" &&
        strtolower(text($peer, "profileStatus")) !== "deleted" &&
        ($owner["workspaceGroupId"] ?? null) === ($peer["workspaceGroupId"] ?? null) &&
        ($excluded !== null ? !isset($excluded[$peer["userId"]]) : !in_array($peer["userId"], blockedIds($owner), true)) &&
        !in_array($owner["userId"], blockedIds($peer), true);
}

function contactCard(array $user): array
{
    $name = text($user, "name");
    return [
        "id" => $user["userId"],
        "name" => $name === "" ? "Contact" : $name,
        "avatarUrl" => is_array($user["images"] ?? null) && is_string($user["images"][0] ?? null) ? $user["images"][0] : "",
    ] + strings($user, "initials city");
}

function blockedPage(Context $ctx): array
{
    $ids = blockedIds(identify($ctx));
    chatPageFlags($ctx->query);
    [$start, $size] = bounds($ctx->query);
    $selected = array_slice($ids, $start, $size);
    try {
        $people = profiles($ctx->db, $selected, PROFILE_FIELDS + ["city" => 1]);
    } catch (\MongoDB\Driver\Exception\Exception) {
        reject(503);
    }
    $items = [];
    foreach ($selected as $id) {
        $items[] = isset($people[$id]) ? contactCard($people[$id]) : ["id" => $id];
    }
    return page($items, $start, count($ids));
}

function accessSnapshot(Context $ctx, ?string $target = null): array
{
    $owner = identify($ctx);
    $id = text($owner, "userId");
    if ($id === "" || $id === "anonymousUser") {
        reject(401);
    }
    $group = null;
    try {
        if ($target !== null) {
            $target = trim($target);
            [$group, $count, $hidden] = changeAccess($ctx, $id, $target, $ctx->body());
            if ($hidden !== null) {
                $owner["blockedUserIds"] = $hidden;
            }
            if ($count !== null) {
                $owner["contactRequestsPending"] = $count;
            }
        }
        return readAccessSnapshot($ctx->db, $owner, $id, $target, $group);
    } catch (\MongoDB\Driver\Exception\Exception) {
        reject(503);
    }
}

function readAccessSnapshot(Database $db, array $owner, string $id, ?string $target, ?string $group): array
{
    $room = null;
    $rows = [];
    $query = ['$or' => [["leftUserId" => $id], ["rightUserId" => $id]]];
    $now = time();
    foreach ($db->chatAccess->find($query) as $row) {
        $status = text($row, "status");
        if ($status === "archived") {
            continue;
        }
        if (text($row, "eventId") !== "" && (
            $row["rightUserId"] !== $id || $status !== "pending" ||
            (text($row, "expiresAtIso") !== "" && strtotime($row["expiresAtIso"]) <= $now)
        )) {
            continue;
        }
        $peer = $row["leftUserId"] === $id ? $row["rightUserId"] : $row["leftUserId"];
        $rows[] = [$peer, $row];
    }
    $ids = array_column($rows, 0);
    $people = profiles($db, $ids, ACCESS_FIELDS);
    $people[$id] = $owner;
    $hidden = blockedIds($owner);
    $excluded = array_fill_keys($hidden, true);
    $records = [];
    foreach ($rows as [$peerId, $row]) {
        $peer = $people[$peerId] ?? null;
        if (!availablePeer($owner, $peer, $excluded)) {
            continue;
        }
        if (text($row, "eventId") === "" && $peerId === $target && ($row["groupChatId"] ?? "") === $group) {
            $pending = $row["status"] === "pending" && $row["requestedBy"] === $id;
            if ($pending || ($group !== "" && $row["status"] === "approved")) {
                $room = $db->chats->findOne(["ownerUserId" => $id, "id" => invitationId($row), "archivedAtIso" => null]);
            } elseif ($row["status"] === "approved") {
                $room = directChat($db, $id, $target);
            }
        }
        $created = text($row, "requestedAtIso");
        $record = [
            "id" => (string) $row["_id"],
            "version" => $row["version"] ?? null,
            "decidedAtIso" => $row["decidedAtIso"] ?? null,
            "contact" => contactCard($peer) + [
                "userId" => $peerId,
                "gender" => text($peer, "gender") === "woman" ? "woman" : "man",
                "headline" => "",
                "createdAtIso" => $created,
                "updatedAtIso" => $row["decidedAtIso"] ?? $created,
                "methods" => [],
            ],
        ] + strings($row, "requestedBy status requestedAtIso");
        foreach (["eventId", "message", "groupChatId"] as $field) {
            if (($row[$field] ?? "") !== "") {
                $record[$field] = $row[$field];
            }
        }
        $records[] = $record;
    }
    usort($records, fn($a, $b) => strcmp($b["requestedAtIso"], $a["requestedAtIso"]));
    return [
        "records" => $records,
        "contacts" => [],
        "pendingCount" => max(0, (int) ($owner["contactRequestsPending"] ?? 0)),
        "blockedCount" => count($hidden),
        ...($room ? ["chat" => chatView($room, $people, $owner, true)] : []),
    ];
}

function accessDecision(?array $current, string $actor, array $command, string $group): ?array
{
    $action = text($command, "action");
    if ($action === "request" && $group !== "") {
        reject(400);
    }
    if (text($current, "eventId") !== "") {
        reject(409);
    }
    if ($action === "request") {
        if ($current && !in_array($current["status"], ["rejected", "archived"], true)) {
            return null;
        }
        $message = text($command, "message");
        if (strlen(mb_convert_encoding($message, "UTF-16BE")) > 320) {
            reject(400);
        }
        return [
            "requestedBy" => $actor, "requestedAtIso" => now(), "status" => "pending",
            ...($message !== "" ? ["message" => $message] : []),
        ];
    }
    if (!in_array($action, ["approve", "reject"], true)) {
        reject(400);
    }
    if (!$current || $current["requestedBy"] === $actor || ($current["groupChatId"] ?? "") !== $group) {
        reject(403);
    }
    $status = $action === "approve" ? "approved" : "rejected";
    if ($current["status"] === $status) {
        return null;
    }
    if ($current["status"] !== "pending" || !isset($current["version"]) || $current["version"] !== ($command["version"] ?? null)) {
        reject(409);
    }
    return ["status" => $status, "decidedAtIso" => now()] + $current;
}

function applyInvitation(Database $db, array $opts, array $row, array $users): void
{
    $creator = $row["requestedBy"];
    $ids = [$row["leftUserId"], $row["rightUserId"]];
    $peer = $ids[0] === $creator ? $ids[1] : $ids[0];
    $pending = $row["status"] === "pending";
    $id = invitationId($row);
    $sent = $row["requestedAtIso"];
    $base = [
        "id" => $id, "channelType" => "contact", "unread" => 0, "revision" => 1,
        "dateIso" => $sent, "lastMessage" => "", "lastSenderId" => "",
    ];
    $key = chatOwnerKey($creator, $id);
    if ($pending) {
        $fields = [
            "memberIds" => [$creator], "ownerUserId" => $creator, "contactGroup" => false,
            "createdBy" => $creator, "createdAtIso" => $sent, "title" => text($users[$peer], "name"),
            "avatar" => text($users[$peer], "initials"),
        ] + $base;
        if (($row["message"] ?? "") !== "") {
            $mid = $id . "-request";
            $msg = [
                "chatId" => $id, "id" => $mid, "clientId" => "", "sender" => text($users[$creator], "name") ?: $creator,
                "senderAvatar" => avatar($users[$creator]), "sentAtIso" => $sent, "time" => chatMessageTime($sent),
                "text" => $row["message"], "mine" => false, "reactions" => [], "readBy" => [], "attachments" => [],
                "messageSenderUserIds" => [$creator], "messageReadByUserIds" => [],
            ];
            $db->chatMessages->updateOne(["_id" => "chat-message:$id:$mid"], ['$setOnInsert' => $msg], $opts + ["upsert" => true]);
            $fields = ["lastMessageId" => $mid, "lastSenderId" => $creator, "lastMessage" => $row["message"]] + $fields;
        }
        $db->chats->updateOne($key, ['$setOnInsert' => $fields, '$addToSet' => ["pendingMemberIds" => $peer]], $opts + ["upsert" => true]);
        return;
    }
    $active = ["id" => $id, "archivedAtIso" => null];
    $remove = ['$pull' => ["pendingMemberIds" => $peer]];
    if ($row["status"] === "rejected") {
        $db->chats->updateMany($active + ["pendingMemberIds" => $peer], $remove, $opts);
        return;
    }
    $room = $db->chats->findOneAndUpdate(
        $key + ["channelType" => "contact", "archivedAtIso" => null],
        ['$addToSet' => ["memberIds" => $peer], '$inc' => ["revision" => 1]] + $remove,
        $opts + ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
    );
    if (!$room) {
        reject(409);
    }
    $group = ($row["groupChatId"] ?? "") !== "" || ($room["contactGroup"] ?? false);
    if ($group) {
        $members = $room["memberIds"];
        foreach ($db->chats->find($active, $opts + ["projection" => ["memberIds" => 1]]) as $copy) {
            array_push($members, ...($copy["memberIds"] ?? []));
        }
        $room["memberIds"] = array_values(array_unique(array_filter(array_map("trim", $members), fn($id) => $id !== "")));
    }
    if ($group || count($room["memberIds"]) > 2) {
        $excluded = array_fill_keys(blockedIds($users[$peer]), true);
        $query = ["userId" => ['$in' => $room["memberIds"]]];
        foreach ($db->users->find($query, $opts + ["projection" => ["userId" => 1, "blockedUserIds" => 1]]) as $member) {
            if (isset($excluded[$member["userId"]]) || in_array($peer, blockedIds($member), true)) {
                reject(409);
            }
        }
        if ($group && !($room["contactGroup"] ?? false)) {
            $creation = ["contactGroup" => true, "groupCreatedBy" => $creator, "groupCreatedAtIso" => $row["decidedAtIso"]];
            $db->chats->updateMany($active + ["contactGroup" => ['$ne' => true]], ['$set' => $creation], $opts);
            $room = $creation + $room;
        }
    }
    $state = [
        "memberIds" => $room["memberIds"],
        "invitedByUserId" => $creator, "invitedAtIso" => $sent,
    ] + strings($room, "dateIso lastMessageId lastMessage lastSenderId lastSubjectUserId");
    if ($group) {
        $state["pendingMemberIds"] = $room["pendingMemberIds"] ?? [];
    }
    $fields = $state + [
        "contactGroup" => $group, "ownerUserId" => $peer,
        "title" => text($users[$creator], "name"), "avatar" => text($users[$creator], "initials"),
    ] + $base;
    foreach (["createdBy", "createdAtIso", "groupCreatedBy", "groupCreatedAtIso"] as $field) {
        if (isset($room[$field])) {
            $fields[$field] = $room[$field];
        }
    }
    $target = chatOwnerKey($peer, $id);
    $saved = $db->chats->updateOne($target, ['$setOnInsert' => $fields], $opts + ["upsert" => true]);
    if ($group) {
        if ($saved->getMatchedCount()) {
            $db->chats->updateOne($target + ["archivedAtIso" => ['$ne' => null]],
                ['$set' => $state, '$unset' => ["archivedAtIso" => ""], '$inc' => ["revision" => 1]], $opts);
        }
        $db->chats->updateMany($active + ["memberIds" => ['$not' => ['$all' => $room["memberIds"]]]],
            ['$set' => ["contactGroup" => true], '$addToSet' => ["memberIds" => ['$each' => $room["memberIds"]]],
             '$inc' => ["revision" => 1]], $opts);
        $db->chats->updateMany($active + ["pendingMemberIds" => $peer], $remove, $opts);
    }
}

function changeAccess(Context $ctx, string $actor, string $target, array $command): array
{
    if ($target === "" || $target === $actor) {
        reject(404);
    }
    foreach (["action", "message", "groupChatId"] as $key) {
        if (isset($command[$key]) && !is_string($command[$key])) {
            reject(400);
        }
    }
    if (isset($command["version"]) && !is_int($command["version"])) {
        reject(400);
    }
    $db = $ctx->db;
    [$ids, $pair] = contactPair([$actor, $target]);
    $group = $command["groupChatId"] ?? "";
    $key = ["_id" => $group !== "" ? $group . ":" . $pair : $pair];
    $session = $db->getManager()->startSession();
    try {
        with_transaction($session, function ($session) use ($ctx, $db, $ids, $key, $actor, $target, $group, $command, &$result) {
            $opts = ["session" => $session];
            $users = [];
            foreach ($db->users->find(["userId" => ['$in' => $ids]], $opts + ["projection" => ACCESS_FIELDS]) as $user) {
                $users[$user["userId"]] = $user;
            }
            $action = $command["action"] ?? "";
            if (in_array($action, ["block", "unblock"], true)) {
                $result = personalBlock($db, $opts, $users, $actor, $target, $action === "block");
                return;
            }
            if (!availablePeer($users[$actor] ?? null, $users[$target] ?? null)) {
                reject(404);
            }
            $row = $db->chatAccess->findOne($key, $opts);
            $draft = accessDecision($row, $actor, $command, $group);
            $count = null;
            if ($draft) {
                if ($row && (!isset($row["version"]) || $row["version"] === PHP_INT_MAX)) {
                    reject(409);
                }
                $saved = $key + ["leftUserId" => $ids[0], "rightUserId" => $ids[1], "version" => ($row["version"] ?? -1) + 1] + $draft;
                if ($row) {
                    if (!$db->chatAccess->replaceOne($key + ["version" => $row["version"]], $saved, $opts)->getMatchedCount()) {
                        reject(409);
                    }
                } else {
                    $db->chatAccess->insertOne($saved, $opts);
                }
                $row = $saved;
                applyInvitation($db, $opts, $row, $users);
                notifyAccess($ctx, $opts, $row, $actor, $users[$target]);
                $pending = $row["status"] === "pending";
                $updated = pendingCounter($db, $opts, $pending ? $target : $actor, $pending ? 1 : -1);
                if (!$pending) {
                    $count = $updated;
                }
            }
            $result = [trim($action) === "reject" ? null : $group, $count, null];
        });
        return $result;
    } catch (\MongoDB\Driver\Exception\Exception $e) {
        reject($e->getCode() === 11000 ? 409 : 503);
    } finally {
        $session->endSession();
    }
}


function pendingCounter(Database $db, array $opts, string $uid, int $delta): int
{
    $next = ['$add' => [['$ifNull' => ['$contactRequestsPending', 0]], $delta]];
    $updated = $db->users->findOneAndUpdate(
        ["userId" => $uid],
        [['$set' => ["contactRequestsPending" => ['$max' => [0, $next]]]]],
        $opts + [
            "projection" => ["_id" => 0, "contactRequestsPending" => 1],
            "returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER,
        ],
    );
    if (!$updated) {
        reject(503);
    }
    return $updated["contactRequestsPending"];
}

function invitationId(array $row): string
{
    $group = text($row, "groupChatId");
    return $group !== "" ? $group : requestRoomId(
        [$row["leftUserId"], $row["rightUserId"]], $row["version"] ?? null, $row["status"] === "pending",
    );
}

function retireAccess(Database $db, array $opts, array $row, string $actor, string $stamp): ?int
{
    $version = $row["version"] ?? null;
    if ($version === PHP_INT_MAX) {
        reject(409);
    }
    $match = ["_id" => $row["_id"], "version" => $version, "status" => $row["status"]];
    $state = ["status" => "archived", "decidedAtIso" => $stamp, "version" => ($version ?? -1) + 1];
    if (!$db->chatAccess->updateOne($match, ['$set' => $state, '$unset' => ["message" => ""]], $opts)->getMatchedCount()) {
        reject(409);
    }
    if ($row["status"] !== "pending") {
        return null;
    }
    $peer = $row["leftUserId"] === $row["requestedBy"] ? $row["rightUserId"] : $row["leftUserId"];
    if (!empty($row["groupChatId"])) {
        $db->chats->updateMany(
            ["id" => $row["groupChatId"], "archivedAtIso" => null, "pendingMemberIds" => $peer],
            ['$pull' => ["pendingMemberIds" => $peer]], $opts,
        );
    }
    $count = pendingCounter($db, $opts, $peer, -1);
    return $actor === $peer ? $count : null;
}

function archiveMember(Database $db, array $opts, array $room, string $stamp): void
{
    $uid = $room["ownerUserId"];
    $fields = ["unread" => 0, "archivedAtIso" => $stamp];
    if (text($room, "lastMessageId") === "" && text($room, "lastMessage") !== "") {
        $latest = $db->chatMessages->findOne(
            ["chatId" => $room["id"], "sentAtIso" => ['$lte' => $stamp]], $opts + ["sort" => MESSAGE_ORDER]
        );
        if ($latest && messagePreview($latest)["lastMessage"] === $room["lastMessage"]) {
            $fields["lastMessageId"] = $latest["id"];
        }
    }
    $old = $db->chats->findOneAndUpdate(
        ["_id" => $room["_id"], "ownerUserId" => $uid, "archivedAtIso" => null],
        ['$set' => $fields, '$inc' => ["revision" => 1]],
        $opts + ["projection" => ["unread" => 1]],
    );
    $delta = -max(0, $old["unread"] ?? 0);
    if ($delta) {
        $db->users->updateOne(["userId" => $uid], ['$inc' => increments($room, $delta)], $opts);
    }
}

function personalBlock(Database $db, array $opts, array $users, string $actor, string $target, bool $block): array
{
    $owner = $users[$actor] ?? null;
    $peer = $users[$target] ?? null;
    if (!$owner) {
        reject(404);
    }
    $existing = in_array($target, blockedIds($owner), true);
    if (!$existing && $block && (!$peer || ($owner["workspaceGroupId"] ?? null) !== ($peer["workspaceGroupId"] ?? null))) {
        reject(404);
    }
    $count = null;
    if ($existing || $block) {
        [$ids] = contactPair([$actor, $target]);
        $query = [
            "leftUserId" => $ids[0], "rightUserId" => $ids[1],
            "eventId" => ['$exists' => false], "status" => ['$in' => ["pending", "approved"]],
        ];
        $stamp = now();
        foreach ($db->chatAccess->find($query, $opts) as $row) {
            if (!empty($row["groupChatId"]) && $row["status"] === "approved") {
                continue;
            }
            if (empty($row["groupChatId"])) {
                $match = [
                    "channelType" => "contact", "contactGroup" => ['$ne' => true], "archivedAtIso" => null,
                    '$or' => [["id" => invitationId($row)], ["memberIds" => ['$all' => $ids, '$size' => 2]]],
                ];
                $db->chats->updateMany(
                    $match + ["ownerUserId" => $target, "memberIds" => $actor],
                    ['$pull' => ["memberIds" => $actor], '$set' => ["title" => "", "avatar" => "", "lastSenderId" => ""], '$inc' => ["revision" => 1]],
                    $opts,
                );
                $projection = ["ownerUserId" => 1, "channelType" => 1, "id" => 1, "lastMessage" => 1, "lastMessageId" => 1];
                foreach ($db->chats->find($match + ["ownerUserId" => $actor], $opts + ["projection" => $projection]) as $room) {
                    archiveMember($db, $opts, $room, $stamp);
                }
            }
            $count = retireAccess($db, $opts, $row, $actor, $stamp) ?? $count;
        }
    }
    $hidden = is_array($owner["blockedUserIds"] ?? null) ? $owner["blockedUserIds"] : [];
    if ($existing !== $block) {
        $matches = array_values(array_filter($hidden, fn($v) => is_string($v) && trim($v) === $target));
        $op = $block ? ['$addToSet' => ["blockedUserIds" => $target]] : ['$pull' => ["blockedUserIds" => ['$in' => $matches]]];
        $saved = $db->users->findOneAndUpdate(["userId" => $actor], $op, $opts + [
            "projection" => ["blockedUserIds" => 1], "returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER,
        ]);
        if (!$saved) {
            reject(503);
        }
        $hidden = $saved["blockedUserIds"] ?? [];
    }
    $hide = $block || in_array($actor, blockedIds($peer ?? []), true);
    hideSender($db, $opts, text($owner, "accountUserId") ?: $actor, $target, $hide);
    hideSender($db, $opts, text($peer, "accountUserId") ?: $target, $actor, $hide);
    return [null, $count, $hidden];
}

function leaveChat(Context $ctx, string $id): array
{
    $user = identify($ctx);
    $actor = text($user, "accountUserId");
    if ($actor === "") {
        $actor = text($user, "userId");
    }
    if ($actor === "" || $actor === "anonymousUser") {
        reject(401);
    }
    $db = $ctx->db;
    try {
        $session = $db->getManager()->startSession();
        with_transaction($session, function ($session) use ($db, $id, $actor, &$result) {
            $result = leaveRoom($db, ["session" => $session], $actor, $id);
        });
        return $result;
    } catch (\MongoDB\Driver\Exception\Exception) {
        reject(503);
    } finally {
        if (isset($session)) {
            $session->endSession();
        }
    }
}

function leaveRoom(Database $db, array $opts, string $actor, string $id): array
{
    $room = $db->chats->findOne(["id" => $id, "ownerUserId" => $actor, "channelType" => "contact"], $opts);
    if (!$room || !in_array($actor, $room["memberIds"] ?? [], true)) {
        reject(404);
    }
    if (empty($room["archivedAtIso"])) {
        $stamp = now();
        $keys = [];
        foreach (array_merge($room["memberIds"], $room["pendingMemberIds"] ?? []) as $peer) {
            if ($peer === $actor) {
                continue;
            }
            [, $pair] = contactPair([$actor, $peer]);
            $keys[] = $pair;
            if ($room["contactGroup"] ?? false) {
                $keys[] = $id . ":" . $pair;
            }
        }
        if ($keys) {
            $filter = ["_id" => ['$in' => $keys], "status" => ['$in' => ["pending", "approved"]]];
            foreach ($db->chatAccess->find($filter, $opts) as $row) {
                if (invitationId($row) === $id && ($row["status"] !== "pending" || $row["requestedBy"] === $actor)) {
                    retireAccess($db, $opts, $row, $actor, $stamp);
                }
            }
        }
        $db->chats->updateMany(
            ["id" => $id, "ownerUserId" => ['$ne' => $actor], "archivedAtIso" => null, "memberIds" => $actor],
            ['$pull' => ["memberIds" => $actor], '$inc' => ["revision" => 1]], $opts,
        );
        archiveMember($db, $opts, $room, $stamp);
    }
    $updated = $db->users->findOne(["userId" => $actor], $opts + ["projection" => ["activities" => 1]]);
    if (!$updated) {
        reject(503);
    }
    $counts = menu($updated);
    return ["chats" => $counts["chats"], "chatCounters" => $counts["chat"]];
}
