<?php
declare(strict_types=1);
namespace MyScoutee;

use MongoDB\Database;
use MongoDB\Operation\FindOneAndUpdate;
use MongoDB\Driver\Exception\BulkWriteException;
const STREAM = "activities:chat:messages";
const MESSAGE_ORDER = ["sentAtIso" => -1, "id" => -1];

function publish(Context $ctx, array $event): void
{
    $ctx->server->redis->rawCommand(
        "XADD",
        STREAM,
        "MINID",
        "~",
        (string) ((int) (microtime(true) * 1000) - 2592000000) . "-0",
        "*",
        "payload",
        json_encode($event, JSON_THROW_ON_ERROR),
        "demo",
        $ctx->demo ? "true" : "false",
    );
}
function icon(array $a, array $people): array
{
    $id = text($a, "id");
    $u = $people[$id] ?? null;
    $deleted = $id !== "" && (!$u || text($u, "status") === "D" || text($u, "profileStatus") === "deleted");
    return [
        "id" => $id,
        "initials" => $deleted ? "DU" : text($a, "initials"),
        "gender" => $deleted ? "deleted" : (text($a, "gender") ?: "man"),
        "imageUrl" => $deleted ? "" : $u["images"][0] ?? "",
    ];
}
function messageViews(Database $db, array $rows, string $uid): array
{
    $ids = $items = [];
    foreach ($rows as $r) {
        foreach ([$r["senderAvatar"] ?? [], ...$r["readBy"] ?? []] as $a) {
            if (isset($a["id"])) {
                $ids[] = $a["id"];
            }
        }
    }
    $people = profiles($db, $ids);
    foreach ($rows as $r) {
        $sender = icon($r["senderAvatar"] ?? [], $people);
        $content = empty($r["deletedAtIso"]) ? $r : [];
        $items[] = strings($r, "id clientId sentAtIso deletedAtIso deletedByUserId deletedByName") +
            strings($content, "text editedAtIso pinnedAtIso pinnedByUserId") + [
                "senderId" => $sender["id"],
                "senderName" => $sender["gender"] === "deleted" ? "Deleted user" : text($r, "sender"),
                "senderInitials" => $sender["initials"],
                "senderGender" => $sender["gender"],
                "senderImageUrl" => $sender["imageUrl"],
                "mine" => $uid === $sender["id"],
                "readBy" => array_map(fn($a) => icon($a, $people), $content["readBy"] ?? []),
                "replyTo" => $content["replyTo"] ?? null,
                "reactions" => $content["reactions"] ?? [],
                "attachments" => $content["attachments"] ?? [],
            ];
    }
    return $items;
}
function increments(array $chat, int $delta): array
{
    $inc = ["activities.chats" => $delta, "activities.chat.all" => $delta];
    if ($chat["channelType"] === "contact") {
        $inc["activities.chat.contacts"] = $delta;
    } elseif (in_array($chat["channelType"], ["appSupport", "supportCase"], true)) {
        $inc["activities.chat.appSupport"] = $delta;
    }
    return $inc;
}
function mark(Context $ctx, array $u, array $chat, array &$rows, bool $whole, string $target = ""): ?array
{
    $db = $ctx->db;
    $uid = $u["userId"];
    $cid = $chat["id"];
    $reader = avatar($u);
    $ts = now();
    $ids = [];
    foreach ($rows as &$r) {
        if (
            ($target && $target !== $r["id"]) ||
            !empty($r["deletedAtIso"]) ||
            ($r["senderAvatar"]["id"] ?? null) === $uid ||
            in_array($uid, $r["messageReadByUserIds"] ?? [], true)
        ) {
            continue;
        }
        $ids[] = $r["id"];
        $r["readBy"][] = $reader;
    }
    if (!$ids && !$whole) {
        return null;
    }
    $match = [
        "chatId" => $cid,
        "senderAvatar.id" => ['$ne' => $uid],
        "messageReadByUserIds" => ['$ne' => $uid],
        "deletedAtIso" => ['$in' => [null, ""]],
    ];
    $alerts = [
        "recipientUserId" => $uid,
        "kind" => "chat-message",
        "sourceType" => "chat",
        "sourceId" => $cid,
        "readAtIso" => null,
    ];
    if (!$whole) {
        $match["id"] = $alerts["payload.messageId"] = ['$in' => $ids];
    }
    $seen = $db->chatMessages
        ->updateMany($match, ['$addToSet' => ["readBy" => $reader, "messageReadByUserIds" => $uid]])
        ->getModifiedCount();
    $changed = $db->userNotifications
        ->updateMany($alerts, [
            [
                '$set' => [
                    "readAtIso" => $ts,
                    "updatedDate" => $ts,
                    "updatedUser" => ['$literal' => $uid],
                    "revision" => ['$add' => [['$ifNull' => ['$revision', 1]], 1]],
                ],
            ],
        ])
        ->getModifiedCount();
    $counts = $changed ? ["activities.notifications" => -$changed] : [];
    $remaining = $whole ? 0 : ['$max' => [0, ['$subtract' => ['$unread', $seen]]]];
    $prev = $db->chats->findOneAndUpdate(
        ["ownerUserId" => $uid, "id" => $cid, "unread" => ['$gt' => 0]],
        [['$set' => ["unread" => $remaining, "revision" => ['$add' => [['$max' => [1, '$revision']], 1]]]]],
    );
    $left = $whole || !$prev ? 0 : max(0, $prev["unread"] - $seen);
    if ($prev) {
        $counts += increments($chat, $left - $prev["unread"]);
    }
    if ($counts) {
        $db->users->updateOne(["userId" => $uid], ['$inc' => $counts]);
    }
    if (!$seen && !$prev) {
        return null;
    }
    $image = $u["images"][0] ?? "";
    $details = ["messageIds" => $ids, "readAtIso" => $ts, "unread" => $left];
    if ($ids) {
        publish(
            $ctx,
            $details + [
                "type" => "read",
                "chatId" => $cid,
                "senderId" => $uid,
                "senderInitials" => $reader["initials"],
                "senderGender" => $reader["gender"],
                "senderImageUrl" => $image,
            ],
        );
    }
    return $details + [
        "userId" => $uid,
        "userInitials" => $reader["initials"],
        "userGender" => $reader["gender"],
        "userImageUrl" => $image,
    ];
}
function history(Context $ctx, array $u, string $cid, array $q, bool $reading = false): array
{
    $db = $ctx->db;
    [$chat] = requireChat($db, $u, $cid);
    [$offset, $size] = bounds($q, 20);
    $target = text($q, "targetMessageId");
    $messages = $db->chatMessages;
    if ($target) {
        $row = $messages->findOne(["chatId" => $cid, "id" => $target], ["projection" => ["sentAtIso" => 1]]);
        if (!$row) {
            reject(404);
        }
        if (text($q, "cursor") === "") {
            $ts = $row["sentAtIso"];
            $newer = $messages->countDocuments([
                "chatId" => $cid,
                '$or' => [["sentAtIso" => ['$gt' => $ts]], ["sentAtIso" => $ts, "id" => ['$gt' => $target]]],
            ]);
            $offset = intdiv($newer, $size) * $size;
        }
    }
    [$rows, $total] = fetchPage($messages, ["chatId" => $cid], MESSAGE_ORDER, $offset, $size);
    $read = $reading && $rows ? mark($ctx, $u, $chat, $rows, !$offset && !$target, $target) : null;
    return page(messageViews($db, $rows, $u["userId"]), $offset, $total) + [
        "read" => $read,
        "notificationUnread" => unread($db, $u["userId"]),
    ];
}
function writeMessage(
    Context $ctx,
    array $u,
    string $cid,
    array $data,
    string $action = "send",
    string $id = "",
    string $client = "",
): array {
    $db = $ctx->db;
    $uid = $u["userId"];
    [$viewer, $copies] = requireChat($db, $u, $cid);
    requirePermission($db, CHAT_ACTIONS[$action] ?? "", $uid, $uid, $cid, ["actorCanAccessChat" => true]);
    if (($ctx->query["userId"] ?? $uid) !== $uid) {
        reject(403);
    }
    $ts = now();
    $content = text($data, "text");
    $attachments = $data["attachments"] ?? [];
    if (!is_array($attachments) || ($content === "" && ($action === "edit" || ($action === "send" && !$attachments)))) {
        reject(400);
    }
    $rows = $db->chatMessages;
    if ($action === "send") {
        $members = $viewer["memberIds"] ?? [];
        if ($viewer["channelType"] === "contact" && count($members) === 2) {
            approvedContactPair($db, $members);
        }
        $id = uuid($client !== "" ? $uid . "\n" . $client : null);
        $msg = [
            "_id" => "chat-message:$cid:$id",
            "chatId" => $cid,
            "id" => $id,
            "clientId" => $client,
            "sender" => $u["name"],
            "senderAvatar" => avatar($u),
            "text" => $content,
            "sentAtIso" => $ts,
            "mine" => false,
            "replyTo" => $data["replyTo"] ?? null,
            "reactions" => [],
            "readBy" => [],
            "attachments" => $attachments,
            "messageSenderUserIds" => [$uid],
            "messageReadByUserIds" => [],
        ];
        try {
            $rows->insertOne($msg);
        } catch (BulkWriteException $e) {
            if ($e->getCode() !== 11000) {
                throw $e;
            }
            $saved = $rows->findOne(["_id" => $msg["_id"], "senderAvatar.id" => $uid]);
            if (!$saved) {
                reject(409);
            }
            return messageViews($db, [$saved], $uid)[0];
        }
    } else {
        $msg = $rows->findOne(["chatId" => $cid, "id" => $id]);
        if (!$msg) {
            reject(404);
        }
        if (in_array($action, ["edit", "delete"], true) && ($msg["senderAvatar"]["id"] ?? null) !== $uid) {
            reject(403);
        }
        if (!empty($msg["deletedAtIso"]) && in_array($action, ["edit", "attachments"], true)) {
            reject(400);
        }
        switch ($action) {
            case "edit":
                $change = ["text" => $content, "editedAtIso" => $ts];
                break;
            case "delete":
                $change = [
                    "text" => "",
                    "deletedAtIso" => $ts,
                    "deletedByUserId" => $uid,
                    "deletedByName" => $u["name"],
                    "attachments" => [],
                    "replyTo" => null,
                    "editedAtIso" => "",
                    "pinnedAtIso" => "",
                    "pinnedByUserId" => "",
                ];
                break;
            case "pin":
                $change = [
                    "pinnedAtIso" => !empty($data["pinned"]) ? $ts : "",
                    "pinnedByUserId" => !empty($data["pinned"]) ? $uid : "",
                ];
                break;
            case "attachments":
                $change = ["attachments" => $attachments];
                break;
            case "reaction":
                $reactions = array_values(array_filter($msg["reactions"] ?? [], fn($r) => $r["userId"] !== $uid));
                if ($emoji = text($data, "emoji")) {
                    $reactions[] = [
                        "userId" => $uid,
                        "userName" => $u["name"],
                        "userInitials" => text($u, "initials"),
                        "userGender" => text($u, "gender"),
                        "emoji" => $emoji,
                        "reactedAtIso" => $ts,
                    ];
                }
                $change = ["reactions" => $reactions];
                break;
            default:
                reject(404);
        }
        $rows->updateOne(["_id" => $msg["_id"]], ['$set' => $change]);
        $msg = $change + $msg;
    }
    $latest = $action === "send" ? $msg : $rows->findOne(["chatId" => $cid], ["sort" => MESSAGE_ORDER]);
    $summary = [
        "lastMessage" => text($latest, "text"),
        "lastSenderId" => $latest["senderAvatar"]["id"] ?? null,
        "dateIso" => $latest["sentAtIso"],
    ];
    $updates = $counts = [];
    foreach ($copies as $copy) {
        $sender = $copy["ownerUserId"] === $uid;
        $update = ['$set' => $summary, '$inc' => ["revision" => 1]];
        if ($action === "send") {
            if ($sender) {
                $update['$set']["unread"] = 0;
            } else {
                $update['$inc']["unread"] = 1;
            }
            $delta = $sender ? -($copy["unread"] ?? 0) : 1;
            if ($delta) {
                $counts[] = [
                    "updateOne" => [["userId" => $copy["ownerUserId"]], ['$inc' => increments($copy, $delta)]],
                ];
            }
        }
        $updates[] = ["updateOne" => [["_id" => $copy["_id"]], $update]];
    }
    if ($updates) {
        $db->chats->bulkWrite($updates, ["ordered" => false]);
    }
    if ($counts) {
        $db->users->bulkWrite($counts, ["ordered" => false]);
    }
    $view = messageViews($db, [$msg], $uid)[0];
    if ($action === "send") {
        notifyChat($ctx, $cid, $copies, $view);
    }
    publish($ctx, $view + ["type" => "message", "chatId" => $cid]);
    return $view;
}
function messages(Server $app): void
{
    $path = "/activities/chats/{id}/messages";
    $app->route("GET", $path, fn(Context $ctx, string $id) => history($ctx, chatActor($ctx), $id, $ctx->query, true));
    $app->route("POST", $path, fn(Context $ctx, string $id) => writeMessage($ctx, identify($ctx), $id, $ctx->body()));
    $app->route(
        "POST",
        $path . "/{message}/{action}",
        fn(Context $ctx, string $id, string $key, string $action) => writeMessage(
            $ctx,
            identify($ctx),
            $id,
            $action === "delete" ? [] : $ctx->body(),
            $action,
            $key,
        ),
    );
}
