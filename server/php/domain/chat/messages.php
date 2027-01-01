<?php
declare(strict_types=1);
namespace MyScoutee;

use MongoDB\Database;
use MongoDB\Operation\FindOneAndUpdate;
const STREAM = "activities:chat:messages";
const MESSAGE_ORDER = ["sentAtIso" => -1, "id" => -1];

function activityRecipients(Database $db, array $copies, string $sender): array
{
    $owners = array_fill_keys(array_column($copies, "ownerUserId"), true);
    unset($owners[""]);
    if ($copies && !(($copies[0]["channelType"] ?? "") === "contact" && empty($copies[0]["contactGroup"]) && count($copies) <= 2)) {
        $filter = ['$or' => [["userId" => $sender],
            ["userId" => ['$in' => array_map("strval", array_keys($owners))], "blockedUserIds" => $sender]]];
        try {
            foreach ($db->users->find($filter, ["projection" => ["userId" => 1, "blockedUserIds" => 1]]) as $user) {
                if ($user["userId"] === $sender) {
                    foreach (blockedIds($user) as $peer) unset($owners[$peer]);
                } else {
                    unset($owners[$user["userId"]]);
                }
            }
        } catch (\MongoDB\Driver\Exception\Exception) {
            return [];
        }
    }
    return $owners;
}

function publish(Context $ctx, array $event, ?array $copies = null): void
{
    if ($copies !== null) {
        $recipients = activityRecipients($ctx->db, $copies, $event["senderId"]);
        if (!$recipients) return;
        $event["recipientIds"] = (object) $recipients;
    }
    try {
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
    } catch (\RedisException) {
        error_log("Unable to publish chat stream event");
    }
}
function missingChatProfile(?array $user): bool
{
    return !$user || strtolower(text($user, "status")) === "d" || strtolower(text($user, "profileStatus")) === "deleted";
}

function messageGender(string $value): string
{
    $gender = strtolower($value);
    if (in_array($gender, ["system", "deleted"], true)) return $gender;
    return str_starts_with($gender, "w") || str_starts_with($gender, "f") ? "woman" : "man";
}

function reactionView(array $row, array $people): array
{
    $reaction = strings($row, "emoji userId userName userInitials userGender reactedAtIso");
    $uid = $reaction["userId"];
    if ($uid !== "" && missingChatProfile($people[$uid] ?? null)) {
        $reaction["userName"] = "Deleted user";
        $reaction["userInitials"] = "DU";
        $reaction["userGender"] = "deleted";
    } else {
        $reaction["userGender"] = messageGender($reaction["userGender"]);
    }
    return $reaction;
}

function icon(array $a, array $people): array
{
    $id = text($a, "id");
    $u = $people[$id] ?? null;
    $deleted = $id !== "" && missingChatProfile($u);
    $gender = $deleted ? "deleted" : messageGender(text($a, "gender"));
    return [
        "id" => $id,
        "initials" => $deleted ? "DU" : text($a, "initials"),
        "gender" => $gender,
        "imageUrl" => $gender === "deleted" ? "" : profileStrings($u["images"] ?? null)[0] ?? "",
    ];
}

function pollView(array $item, array $people, ?callable $hidden = null): array
{
    return mapPollVotes($item, $hidden, static function (string $id) use ($people, $hidden): ?array {
        $user = $people[$id] ?? null;
        if (missingChatProfile($user)) {
            return ["name" => "Deleted user", "initials" => "DU", "gender" => "deleted", "imageUrl" => ""];
        }
        if ($hidden) {
            return null;
        }
        $name = text($user, "name");
        $name = $name !== "" ? $name : $id;
        $fields = icon(["id" => $id, "initials" => chatInitials($user, $name), "gender" => text($user, "gender")], $people);
        unset($fields["id"]);
        return ["name" => $name] + $fields;
    });
}

function preparePolls(Database $db, array $attachments): array
{
    $people = profiles($db, pollVoters($attachments));
    return array_map(fn($item) => is_array($item) ? pollView($item, $people) : $item, $attachments);
}

function messageProfileIds(array $rows): array
{
    $ids = [];
    foreach ($rows as $r) {
        $quote = is_array($r["replyTo"] ?? null) ? $r["replyTo"] : [];
        $related = [text($r, "subjectUserId"), text($quote, "subjectUserId"), text($quote, "senderId"),
            text($r, "pinnedByUserId"), text($r, "deletedByUserId"),
            ...pollVoters($r["attachments"] ?? []),
            ...array_column($r["reactions"] ?? [], "userId"), ...array_column($r["attachments"] ?? [], "ownerUserId")];
        foreach ($related as $id) {
            if ($id !== "") {
                $ids[] = $id;
            }
        }
        foreach ([$r["senderAvatar"] ?? [], ...$r["readBy"] ?? []] as $a) {
            if (isset($a["id"])) {
                $ids[] = $a["id"];
            }
        }
    }
    return profileStrings($ids);
}

function messageViews(Database $db, array $rows, array $user, array $room): array
{
    return renderMessages($rows, $user, $room, profiles($db, messageProfileIds($rows), ACCESS_FIELDS));
}

function messageDelivery(Database $db, array $message, array $user, array $copies): array
{
    $related = messageProfileIds([$message]);
    $ids = array_fill_keys($related, true);
    $owners = $members = $affected = $views = [];
    foreach ($copies as $copy) {
        $owner = text($copy, "ownerUserId");
        if ($owner !== "") {
            $owners[$owner] = true;
            $members[$owner] = $owner;
        }
        foreach (profileStrings($copy["memberIds"] ?? null) as $member) {
            $members[$member] = $member;
        }
    }
    $people = profiles($db, [...$related, ...array_values($members), $user["userId"]], ACCESS_FIELDS);
    $room = ["memberIds" => array_values($members)];
    $render = fn($viewer) => renderMessages([$message], $viewer, $room, $people)[0];
    foreach ($people as $id => $person) {
        foreach (blockedIds($person) as $peer) {
            if (isset($ids[$peer])) $affected[$id] = true;
            if (isset($ids[$id])) $affected[$peer] = true;
        }
    }
    $event = $render(["userId" => ""]) + ["type" => "message", "chatId" => $message["chatId"]];
    unset($event["mine"]);
    foreach (array_intersect_key($people, $affected, $members) as $id => $person) {
        $views[$id] = $render($person);
    }
    if ($views) $event["viewerMessages"] = (object) $views;
    if (($copies[0]["channelType"] ?? "") === "contact") $event["recipientIds"] = (object) $owners;
    return [$render($user), $event];
}

function renderMessages(array $rows, array $user, array $room, array $people): array
{
    $items = [];
    [, $blocked, $shared, $notice] = chatVisibility($people, $user, $room);
    $hidden = fn(string $id) => $id !== "" && $id !== $user["userId"] && $blocked($id);
    $visible = fn(array $rows, string $key) => array_values(array_filter($rows, fn($row) => is_array($row) && !$hidden(text($row, $key))));
    foreach ($rows as $r) {
        $sender = icon($r["senderAvatar"] ?? [], $people);
        $content = empty($r["deletedAtIso"]) ? $r : [];
        $quote = is_array($content["replyTo"] ?? null) ? $content["replyTo"] : [];
        $reply = text($quote, "id") !== "" ? strings($quote, "id sender text") : null;
        if ($reply !== null) {
            $reply["text"] = $notice($reply["text"], text($quote, "subjectUserId"));
            $author = text($quote, "senderId");
            if ($hidden($author) && !$shared($author)) {
                $reply["sender"] = "";
            }
        }
        $restricted = $hidden($sender["id"]);
        $view = strings($r, "id clientId sentAtIso deletedAtIso deletedByUserId deletedByName") +
            strings($content, "editedAtIso pinnedAtIso pinnedByUserId") + [
                "text" => $notice(text($content, "text"), text($content, "subjectUserId")),
                "senderId" => $sender["id"],
                "senderName" => $sender["gender"] === "deleted" ? "Deleted user" : text($r, "sender"),
                "senderInitials" => $sender["initials"],
                "senderGender" => $sender["gender"],
                "senderImageUrl" => $sender["imageUrl"],
                "mine" => $user["userId"] === $sender["id"],
                "readBy" => array_map(fn($a) => icon($a, $people), $visible($content["readBy"] ?? [], "id")),
                "replyTo" => $reply,
                "reactions" => array_map(fn($a) => reactionView($a, $people), $visible($content["reactions"] ?? [], "userId")),
                "attachments" => $restricted ? [] : array_map(
                    fn($item) => pollView(messageAttachmentText($item) + ["sizeBytes" => $item["sizeBytes"] ?? null], $people, $hidden),
                    $visible($content["attachments"] ?? [], "ownerUserId"),
                ),
            ];
        if ($hidden($view["pinnedByUserId"])) {
            $view["pinnedByUserId"] = "";
        }
        if ($hidden($view["deletedByUserId"])) {
            $view["deletedByUserId"] = $view["deletedByName"] = "";
        }
        if ($restricted) {
            $view["clientId"] = $view["senderId"] = "";
            if (!$shared($sender["id"])) {
                $view["senderHidden"] = true;
                $view["senderName"] = $view["senderInitials"] = $view["senderGender"] = $view["senderImageUrl"] = "";
            }
        }
        $items[] = $view;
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
function mark(Context $ctx, array $u, array $chat, array &$rows, bool $whole, string $target = "", ?array $copies = null): ?array
{
    $db = $ctx->db;
    $uid = $u["userId"];
    $cid = $chat["id"];
    $reader = icon(["initials" => chatInitials($u, text($u, "name") ?: $uid)] + avatar($u), [$uid => $u]);
    $image = $reader["imageUrl"];
    unset($reader["imageUrl"]);
    $ts = now();
    $ids = [];
    $match = [
        "chatId" => $cid,
        "senderAvatar.id" => ['$ne' => $uid],
        "messageReadByUserIds" => ['$ne' => $uid],
        "deletedAtIso" => ['$in' => [null, ""]],
    ];
    $recipient = text($u, "accountUserId") ?: $uid;
    $alerts = [
        "recipientUserId" => $recipient,
        "hiddenByBlock" => ['$ne' => true],
        "kind" => "chat-message",
        "sourceType" => "chat",
        "sourceId" => $cid,
        "readAtIso" => null,
    ];
    $update = ['$addToSet' => ["readBy" => $reader, "messageReadByUserIds" => $uid]];
    foreach ($rows as $index => $row) {
        $key = text($row, "id");
        if ($key === "" || ($target !== "" && $key !== $target) || text($row, "deletedAtIso") !== ""
            || text($row["senderAvatar"] ?? null, "id") === $uid
            || in_array($uid, $row["messageReadByUserIds"] ?? [], true)
            || in_array($uid, profileStrings(array_column($row["readBy"] ?? [], "id")), true)) {
            continue;
        }
        if (!$whole) {
            $result = $db->chatMessages->updateOne($match + ["id" => $key], $update);
            if (!$result->getModifiedCount()) continue;
            $rows[$index]["readBy"][] = $reader;
            $rows[$index]["messageReadByUserIds"][] = $uid;
        }
        $ids[] = $key;
    }
    if (!$whole) {
        if (!$ids) return null;
        $alerts["payload.messageId"] = ['$in' => $ids];
    }
    $changed = $db->userNotifications
        ->updateMany($alerts, [
            [
                '$set' => [
                    "readAtIso" => $ts,
                    "updatedDate" => $ts,
                    "updatedUser" => ['$literal' => $recipient],
                    "revision" => ['$add' => [['$ifNull' => ['$revision', 1]], 1]],
                ],
            ],
        ])
        ->getModifiedCount();
    if ($changed) {
        $db->users->updateOne(["userId" => $recipient], ['$inc' => ["activities.notifications" => -$changed]]);
    }
    $owner = ($chat["ownerUserId"] ?? null) === $uid;
    if ($whole) {
        $previous = $owner && ($chat["unread"] ?? 0) > 0;
        if (!$previous && !$ids) return null;
        $seen = $db->chatMessages->updateMany($match, $update)->getModifiedCount();
        if (!$previous && !$seen) return null;
    }
    $left = 0;
    if ($owner) {
        $remaining = $whole ? 0 : ['$max' => [0, ['$subtract' => ['$unread', count($ids)]]]];
        $prev = $db->chats->findOneAndUpdate(
            ["ownerUserId" => $uid, "id" => $cid, "archivedAtIso" => null, "unread" => ['$gt' => 0]],
            [['$set' => ["unread" => $remaining, "revision" => ['$add' => [['$max' => [1, '$revision']], 1]]]]],
        );
        if ($prev) {
            $left = $whole ? 0 : max(0, $prev["unread"] - count($ids));
            $db->users->updateOne(["userId" => $uid], ['$inc' => increments($prev, $left - $prev["unread"])]);
        }
    }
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
            $copies ?? [$chat],
        );
    }
    return $details + [
        "userId" => $uid,
        "userInitials" => $reader["initials"],
        "userGender" => $reader["gender"],
        "userImageUrl" => $image,
    ];
}
function archivedText(array $row, string $cutoff): array
{
    $visible = static function ($value) use ($cutoff): bool {
        $at = is_string($value) ? chatInstant($value) : null;
        return $at !== null && $at <= $cutoff;
    };
    if (!empty($row["deletedAtIso"]) || empty($row["editedAtIso"]) || $visible($row["editedAtIso"])) {
        return $row;
    }
    foreach (array_reverse($row["previousText"] ?? []) as $version) {
        if ($version !== null && $visible(($version["editedAtIso"] ?? "") ?: $row["sentAtIso"])) {
            return ["text" => $version["text"], "editedAtIso" => $version["editedAtIso"] ?? ""] + $row;
        }
    }
    return ["text" => "Message unavailable", "editedAtIso" => ""] + $row;
}

function history(Context $ctx, array $u, string $cid, array $q, bool $reading = false): array
{
    $db = $ctx->db;
    [$offset, $size] = bounds($q, 20);
    [$chat, $copies, , $u] = requireChat($db, $u, $cid, true);
    $match = ["chatId" => $chat["id"]];
    if (!empty($chat["archivedAtIso"])) {
        $match["sentAtIso"] = ['$lte' => $chat["archivedAtIso"]];
    }
    $anchor = chatCursor(text($q, "cursor"));
    $target = text($q, "targetMessageId");
    $messages = $db->chatMessages;
    if ($target !== "") {
        $row = $messages->findOne($match + ["id" => $target], ["projection" => ["sentAtIso" => 1]]);
        if (!$row) {
            reject(404);
        }
        if (text($q, "cursor") === "") {
            $ts = text($row, "sentAtIso");
            $query = $match + [
                '$or' => [["sentAtIso" => ['$gt' => $ts]], ["sentAtIso" => $ts, "id" => ['$gt' => $target]]],
            ];
            $newer = $messages->countDocuments($query);
            if ($newer >= $size) {
                $boundary = $messages->findOne($query, [
                    "sort" => ["sentAtIso" => 1, "id" => 1],
                    "skip" => $newer % $size,
                    "projection" => ["_id" => 0, "id" => 1, "sentAtIso" => 1],
                ]);
                if ($boundary) {
                    $anchor = ["id" => $boundary["id"], "at" => $boundary["sentAtIso"]];
                }
            }
        }
    }
    [$rows, $total, $cursor] = fetchPage($messages, $match, MESSAGE_ORDER, $offset, $size, $anchor);
    if (!empty($chat["archivedAtIso"])) {
        $cutoff = chatInstant($chat["archivedAtIso"]);
        $rows = array_map(fn($row) => archivedText($row, $cutoff), $rows);
    }
    $read = $reading && $rows && empty($chat["archivedAtIso"]) ? mark($ctx, $u, $chat, $rows, !$offset && $target === "" && empty($anchor["at"]), $target, $copies) : null;
    return [
        "items" => messageViews($db, $rows, $u, $chat),
        "total" => $total,
        "nextCursor" => $cursor,
        "read" => $read,
        "notificationUnread" => unread($db, text($u, "accountUserId") ?: $u["userId"]),
    ];
}
function pendingReply(mixed $value): ?array
{
    $id = is_array($value) ? text($value, "id") : "";
    return $id === "" ? null : ["id" => $id, "sender" => "", "text" => ""];
}

function finishReply(object $rows, array $message, array $input): array
{
    $id = $message["replyTo"]["id"];
    $source = $rows->findOne(["chatId" => $message["chatId"], "id" => $id], [
        "projection" => ["senderAvatar" => 1, "sender" => 1, "deletedAtIso" => 1, "subjectUserId" => 1, "text" => 1],
    ]);
    $unavailable = ["id" => $id, "sender" => "Deleted user", "text" => "Message unavailable"];
    $reply = $unavailable;
    if ($source !== null && text($source, "deletedAtIso") === "") {
        $subject = text($source, "subjectUserId");
        $reply = $subject !== ""
            ? ["id" => $id, "subjectUserId" => $subject, "sender" => "System", "text" => text($source, "text")]
            : ["id" => $id, "sender" => text($source, "sender"), "text" => text($input, "text")];
        $author = text($source["senderAvatar"] ?? null, "id");
        if ($author !== "") {
            $reply["senderId"] = $author;
        }
    }
    $filter = ["_id" => $message["_id"], "replyTo.id" => $id, "replyTo.sender" => "", "replyTo.text" => ""];
    $result = $rows->updateOne($filter, ['$set' => ["replyTo" => $reply]]);
    return $result->getMatchedCount() ? $reply : $unavailable;
}

function saveMessageChange(object $db, array $message, array $change): array
{
    $rows = $db->chatMessages;
    $match = ["_id" => $message["_id"], "chatId" => $message["chatId"]];
    foreach (["editedAtIso", "deletedAtIso"] as $field) {
        $match[$field] = ($message[$field] ?? "") !== "" ? $message[$field] : ['$in' => [null, ""]];
    }
    if (isset($message["replyTo"])) {
        $match["replyTo.text"] = $message["replyTo"]["text"] ?? null;
    }
    if (isset($change["deletedAtIso"])) {
        $change += ["readBy" => [], "messageReadByUserIds" => [], "reactions" => [], "messageReactionUserIds" => []];
    }
    try {
        $result = $rows->updateOne($match, ['$set' => $change]);
        if (!$result->getMatchedCount()) {
            reject(409);
        }
        if (isset($change["deletedAtIso"])) {
            redactReplies($rows, $message);
            $db->chats->updateMany(
                ["id" => $message["chatId"], "archivedAtIso" => ['$ne' => null], "lastMessageId" => $message["id"]],
                HIDDEN_CHAT_PREVIEW,
            );
        }
    } catch (\MongoDB\Driver\Exception\Exception) {
        reject(503);
    }
    return $change + $message;
}

function messagePreview(array $latest): array
{
    $deleted = text($latest, "deletedAtIso") !== "";
    $subject = $deleted ? "" : text($latest, "subjectUserId");
    $summary = $deleted ? "Deleted a message" : text($latest, "text");
    if ($summary === "" && isset($latest["attachments"][0])) {
        $first = $latest["attachments"][0];
        $summary = match (strtolower(text($first, "type"))) {
            "image" => "Sent an image",
            "event" => "Shared an event",
            "asset" => "Shared an asset",
            "voice" => "Sent a voice clip",
            "poll" => "Created a poll",
            "link" => "Shared a link",
            default => ($title = text($first, "title")) !== "" ? $title : "Shared an attachment",
        };
    }
    return [
        "lastMessageId" => text($latest, "id"),
        "lastMessage" => $summary,
        "lastSubjectUserId" => $subject === "" ? null : $subject,
        "lastSenderId" => text($latest["senderAvatar"] ?? null, "id"),
        "dateIso" => $latest["sentAtIso"] ?? "",
    ];
}

function messageAttachmentText(array $value): array
{
    $item = strings($value, "id type title entityId assetType ownerUserId status unavailableReason subtitle description url previewUrl mimeType");
    if ($item["status"] !== "unavailable") $item["status"] = "available";
    return $item;
}

function normalizeMessageAttachments(mixed $values): array
{
    if (!is_array($values) || !array_is_list($values)) reject(400);
    $items = [];
    foreach ($values as $value) {
        if (!is_array($value)) continue;
        $item = messageAttachmentText($value);
        if ($item["type"] === "" || ($item["title"] === "" && $item["url"] === "" && $item["previewUrl"] === "")) continue;
        if ($item["id"] === "") $item["id"] = uuid();
        if (is_int($value["sizeBytes"] ?? null)) $item["sizeBytes"] = max(0, $value["sizeBytes"]);
        $items[] = $item;
    }
    return $items;
}

function messageAttachmentFields(array $attachments): array
{
    $keys = [];
    foreach ($attachments as $item) {
        if (!is_array($item)) continue;
        $type = strtolower(text($item, "type"));
        $id = text($item, "entityId");
        if ($type !== "" && $id !== "") $keys[] = $type . ":" . $id;
    }
    return ["attachments" => $attachments, "messageAttachmentKeys" => array_values(array_unique($keys)),
        "pollVoterUserIds" => pollVoters($attachments, forIndex: true)];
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
    try {
        return persistMessage($ctx, $u, $cid, $data, $action, trim($id), trim($client));
    } catch (\MongoDB\Driver\Exception\Exception) {
        reject(503);
    }
}

function ensureChatOwners(Database $db, array $copies, string $actor, string $cid): array
{
    $members = [$actor => $actor];
    foreach ($copies as $copy) {
        foreach (profileStrings($copy["memberIds"] ?? null) as $uid) $members[$uid] = $uid;
    }
    foreach ($copies as $copy) unset($members[$copy["ownerUserId"]]);
    foreach ($members as $uid) {
        $count = $db->chatMessages->countDocuments([
            "chatId" => $cid, "senderAvatar.id" => ['$ne' => $uid], "readBy.id" => ['$ne' => $uid],
        ]);
        $key = chatOwnerKey($uid, $cid);
        $copy = $key + ["ownerUserId" => $uid, "unread" => min($count, 2147483647)] + $copies[0];
        $db->chats->updateOne($key, ['$setOnInsert' => $copy], ["upsert" => true]);
        $copies[] = $copy;
    }
    return $copies;
}

function messageChange(
    array $msg, string $action, array $data, array $attachments, array $author, string $name, string $ts,
): ?array {
    $uid = $author["id"];
    if (in_array($action, ["edit", "delete"], true) && text($msg["senderAvatar"] ?? null, "id") !== $uid) {
        reject(403);
    }
    if (text($msg, "deletedAtIso") !== "" && in_array($action, ["edit", "attachments"], true)) {
        reject(400);
    }
    switch ($action) {
        case "edit":
            $content = text($data, "text");
            if (($msg["text"] ?? "") === $content) return null;
            $previous = $msg["previousText"] ?? [];
            $previous[] = ["text" => $msg["text"] ?? "", "editedAtIso" => $msg["editedAtIso"] ?? ""];
            $change = ["text" => $content, "editedAtIso" => $ts, "previousText" => $previous];
            break;
        case "delete":
            $change = [
                "text" => "",
                "deletedAtIso" => $ts,
                "previousText" => [],
                "deletedByUserId" => $uid,
                "deletedByName" => $name,
                ...messageAttachmentFields([]),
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
            $merged = mergePollVotes($msg["attachments"] ?? [], $attachments, $uid);
            $change = messageAttachmentFields($merged);
            break;
        case "reaction":
            $reactions = array_values(array_filter($msg["reactions"] ?? [], fn($r) => text($r, "userId") !== $uid));
            $emoji = text($data, "emoji");
            if ($emoji !== "") {
                $reactions[] = [
                    "userId" => $uid,
                    "userName" => $name,
                    "userInitials" => $author["initials"],
                    "userGender" => $author["gender"],
                    "emoji" => $emoji,
                    "reactedAtIso" => $ts,
                ];
            }
            $ids = profileStrings(array_column($reactions, "userId"));
            $change = ["reactions" => $reactions, "messageReactionUserIds" => array_values(array_unique($ids))];
            break;
        default:
            reject(404);
    }
    return $change;
}

function persistMessage(
    Context $ctx, array $u, string $cid, array $data, string $action, string $id, string $client,
): array {
    $db = $ctx->db;
    if (!isset(CHAT_ACTIONS[$action])) reject(404);
    if ($action !== "send" && $id === "") reject(400);
    if (isset($data["pinned"]) && !is_bool($data["pinned"])) reject(400);
    foreach (["text", "emoji"] as $field) {
        if (isset($data[$field]) && !is_string($data[$field])) reject(400);
    }
    $content = text($data, "text");
    $attachments = normalizeMessageAttachments($data["attachments"] ?? []);
    if ($content === "" && ($action === "edit" || ($action === "send" && !$attachments))) {
        reject(400);
    }
    $profileId = $u["userId"];
    [$viewer, $copies, , $u] = requireChat($db, $u, $cid, missingStatus: 403);
    $uid = $u["userId"];
    $cid = $viewer["id"];
    requirePermission($db, CHAT_ACTIONS[$action], $uid, $uid, $cid, ["actorCanAccessChat" => true]);
    if (!in_array(text($ctx->query, "userId"), ["", $uid, $profileId], true)) {
        reject(403);
    }
    $ts = now();
    if ($action === "send" || $action === "attachments") {
        $attachments = preparePolls($db, $attachments);
    }
    $rows = $db->chatMessages;
    $name = text($u, "name") ?: $uid;
    $author = icon(["initials" => chatInitials($u, $name)] + avatar($u), [$uid => $u]);
    unset($author["imageUrl"]);
    if ($action === "send") {
        $members = array_unique(profileStrings($viewer["memberIds"] ?? null));
        if (($viewer["channelType"] ?? "") === "contact" && empty($viewer["contactGroup"]) && count($members) === 2) {
            foreach ($members as $peer) {
                if ($peer !== $uid) approvedContactPair($db, [$uid, $peer]);
            }
        }
        $copies = ensureChatOwners($db, $copies, $uid, $cid);
        $id = uuid($client !== "" ? $uid . "\n" . $client : null);
        $msg = [
            "_id" => "chat-message:$cid:$id",
            "chatId" => $cid,
            "id" => $id,
            "clientId" => $client,
            "sender" => $name,
            "senderAvatar" => $author,
            "text" => $content,
            "sentAtIso" => $ts,
            "time" => chatMessageTime($ts),
            "mine" => false,
            "replyTo" => pendingReply($data["replyTo"] ?? null),
            "reactions" => [],
            "readBy" => [],
            ...messageAttachmentFields($attachments),
            "messageReactionUserIds" => [],
            "messageSenderUserIds" => [$uid],
            "messageReadByUserIds" => [],
        ];
        try {
            $rows->insertOne($msg);
        } catch (\MongoDB\Driver\Exception\Exception $e) {
            if ($client === "" || $e->getCode() !== 11000) {
                throw $e;
            }
            $saved = $rows->findOne(["_id" => $msg["_id"], "senderAvatar.id" => $uid]);
            if (!$saved) {
                reject(503);
            }
            return messageViews($db, [$saved], $u, $viewer)[0];
        }
        if ($msg["replyTo"] !== null) {
            $msg["replyTo"] = finishReply($rows, $msg, $data["replyTo"]);
        }
    } else {
        $msg = $rows->findOne(["chatId" => $cid, "id" => $id]);
        if (!$msg) {
            reject(404);
        }
        $change = messageChange($msg, $action, $data, $attachments, $author, $name, $ts);
        if ($change === null) return messageViews($db, [$msg], $u, $viewer)[0];
        $msg = saveMessageChange($db, $msg, $change);
    }
    $latest = $action === "send" ? $msg : $rows->findOne(["chatId" => $cid], ["sort" => MESSAGE_ORDER]);
    $summary = $latest ? messagePreview($latest) : null;
    $updates = $counts = [];
    foreach ($summary ? $copies : [] as $copy) {
        $sender = $copy["ownerUserId"] === $uid;
        $update = ['$set' => $summary, '$inc' => ["revision" => 1]];
        if ($action === "send") {
            $previous = max(0, $copy["unread"] ?? 0);
            $delta = $sender ? -$previous : (int) ($previous < 2147483647);
            if ($sender) {
                $update['$set']["unread"] = 0;
            } elseif ($delta) {
                $update['$inc']["unread"] = 1;
            }
            if ($delta) {
                $counts[] = [
                    "updateOne" => [["userId" => $copy["ownerUserId"]], ['$inc' => increments($copy, $delta)]],
                ];
            }
        }
        $updates[] = ["updateOne" => [["_id" => $copy["_id"], "archivedAtIso" => null], $update]];
    }
    if ($updates) {
        $db->chats->bulkWrite($updates, ["ordered" => false]);
    }
    if ($counts) {
        $db->users->bulkWrite($counts, ["ordered" => false]);
    }
    [$view, $event] = messageDelivery($db, $msg, $u, $copies);
    publish($ctx, $event);
    if ($action === "send") {
        notifyChat($ctx, $cid, $copies, $event);
    }
    return $view;
}
function messageBody(Context $ctx): array
{
    $raw = ltrim($ctx->request->rawBody());
    if (trim($raw) === "null") return [];
    if (!str_starts_with($raw, "{")) reject(400);
    return $ctx->body();
}

function messages(Server $app): void
{
    $path = "/activities/chats/{id}/messages";
    chatReadRoute($app, $path, fn(Context $ctx, string $id) => history($ctx, chatActor($ctx), $id, $ctx->query, true));
    $app->route("POST", $path, fn(Context $ctx, string $id) => writeMessage($ctx, identify($ctx), $id, messageBody($ctx)));
    $app->route(
        "POST",
        $path . "/{message}/{action}",
        function (Context $ctx, string $id, string $key, string $action) {
            $actor = identify($ctx);
            if ($action === "send") reject(404);
            return writeMessage($ctx, $actor, $id, $action === "delete" ? [] : messageBody($ctx), $action, $key);
        },
    );
}
