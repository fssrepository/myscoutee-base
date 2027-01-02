<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\BSON\ObjectId;
use MongoDB\Operation\FindOneAndUpdate;

function presence(Context $ctx, string $cid, string $command, string ...$args): array|int
{
    return roomPresence($ctx->server->redis, $ctx->demo, $cid, $command, ...$args);
}

function roomPresence(\Redis $redis, bool $demo, string $cid, string $command, string ...$args): array|int
{
    $key = "activities:chat:presence:" . ($demo ? "demo:" : "real:") . $cid;
    if ($command === "leave") {
        return $redis->zRem($key, implode(":", $args));
    }
    $now = (int) $redis->time()[0];
    $redis->multi();
    try {
        $redis->zRemRangeByScore($key, "-inf", (string) $now);
        if ($command === "join") {
            $redis->zAdd($key, $now + 90, implode(":", $args));
            $redis->expire($key, 100);
        } else {
            $redis->zRange($key, 0, -1);
        }
    } catch (\Throwable $error) {
        $redis->discard();
        throw $error;
    }
    $result = $redis->exec();
    if ($result === false || in_array(false, $result, true)) {
        throw new \RedisException("Chat presence transaction failed");
    }
    if ($command === "join") {
        return (int) $result[2];
    }
    $online = [];
    foreach ($result[1] as $entry) {
        $online[substr($entry, 0, -37)] = true;
    }
    return array_values(array_filter($args, static fn($id) => !isset($online[$id])));
}
function pushDevices(array $user): \Generator
{
    $loc = $user["locationCoordinates"] ?? [];
    foreach (["latitude", "longitude"] as $field) {
        $value = $loc[$field] ?? null;
        if (!is_int($value) && (!is_float($value) || !is_finite($value))) {
            return;
        }
    }
    foreach ($user["devices"] ?? [] as $d) {
        if (!is_array($d) || ($d["notificationsEnabled"] ?? null) !== true) {
            continue;
        }
        $token = deviceAddress($d);
        if ($token !== "" && text($d, "platform") === "ios-native") {
            $token = "ios:" . $token;
        }
        if ($token !== "") {
            yield text($d, "deviceId") => $token;
        }
    }
}
function notificationBrand(array $brand): array
{
    return [
        "productName" => text($brand, "productName"),
        "productLogoUrl" => text($brand, "logoUrl"),
        "productBrandingRevision" => (string) max(0, (int) ($brand["revision"] ?? 0)),
    ];
}

function huaweiCredentials(): ?array
{
    $id = trim((string) getenv("HUAWEI_PUSH_CLIENT_ID"));
    $secret = trim((string) getenv("HUAWEI_PUSH_CLIENT_SECRET"));
    return ctype_digit($id) && $secret !== "" ? [$id, $secret] : null;
}

function deliveryDevices(array $user, bool $firebase, bool $huawei): object
{
    $snapshot = [];
    foreach (pushDevices($user) as $key => $token) {
        if ($key !== "" && (str_starts_with($token, "hms:") ? $huawei : $firebase)) {
            $snapshot[$key] = hash("sha256", $token);
        }
    }
    return (object) $snapshot;
}

function notifyChat(Context $ctx, string $cid, array $copies, array $v): void
{
    $sender = text($v, "senderId");
    if (strtolower(text($v, "senderGender")) === "system") return;
    $members = [];
    foreach ($copies as $c) {
        foreach ([text($c, "ownerUserId"), ...profileStrings($c["memberIds"] ?? [])] as $uid) {
            if ($uid !== "" && $uid !== $sender) {
                $members[$uid] = $uid;
            }
        }
    }
    if (!$members) {
        return;
    }
    $ids = presence($ctx, $cid, "offline", ...array_values($members));
    if (!$ids) {
        return;
    }
    $settings = chatDeliverySettings($ctx, $ids, [], $sender);
    $ids = array_map("strval", array_keys($settings[1]));
    if (!$ids) {
        return;
    }
    [$brand, , , $space] = $settings;
    $name = text($v, "senderName");
    $mid = text($v, "id");
    $ts = text($v, "sentAtIso");
    $title = text($copies[0], "title");
    if ($title === "") $title = $name === "" ? "Chat" : $name;
    $content = text($v, "text");
    $preview = $content;
    $raw = mb_convert_encoding($content, "UTF-16LE", "UTF-8");
    if (strlen($raw) > 280) {
        $cut = substr($raw, 0, 274);
        // Replace a split surrogate just as the Go UTF-16 decoder does.
        if (ord($cut[273]) >= 0xd8 && ord($cut[273]) <= 0xdb) $cut = substr($cut, 0, 272) . "\xFD\xFF";
        $preview = mb_convert_encoding($cut, "UTF-8", "UTF-16LE") . "...";
    }
    $body = $preview !== ""
        ? ($name === "" ? $preview : $name . ": " . $preview)
        : ($name === "" ? "New chat message" : $name . " sent a message.");
    $url = "/game?" . chatQuery(["chatId" => $cid, "messageId" => $mid]);
    $logo = text($brand, "logoUrl");
    $icon = text($v, "senderImageUrl") ?: $logo;
    $payload = [
        "chatId" => $cid,
        "messageId" => $mid,
        "senderId" => $sender,
        "senderName" => $name,
        "chatTitle" => $title,
        "text" => $content,
        "notification_title_key" => "notification.kind.chat-message.title",
        "notification_message_key" => "notification.kind.chat-message.message",
        ...notificationBrand($brand),
        "type" => "chat-message",
        "title" => $title,
        "body" => $body,
        "url" => $url,
        "tag" => "chat-" . $cid,
        "icon" => $icon,
        "badge" => $logo,
    ];
    if ($space !== "") $payload["workspaceGroupId"] = $space;
    $instant = chatInstant($ts);
    if ($instant !== null) {
        $millis = (int) (new \DateTimeImmutable(substr($instant, 0, 23) . "Z"))->format("Uv");
        if ($millis > 0) $payload["timestampMillis"] = (string) $millis;
    }
    storeChatAlert($ctx, $settings, $ids, $sender, $cid, jobStamp(microtime(true)), $payload);
}

function deliveryUsers(\MongoDB\Database $db, array $ids, string $sender, bool $devices = true, array $opts = []): array
{
    $fields = ["userId" => 1, "accountUserId" => 1, "workspaceGroupId" => 1, "blockedUserIds" => 1];
    if ($devices) {
        $fields += ["devices" => 1, "locationCoordinates" => 1];
    }
    $lookup = $sender !== "" ? [...$ids, $sender] : $ids;
    $users = [];
    foreach ($db->users->find(["userId" => ['$in' => $lookup]], $opts + ["projection" => $fields]) as $user) {
        $users[$user["userId"]] = $user;
    }
    $hidden = array_flip(blockedIds($users[$sender] ?? []));
    $visible = [];
    foreach ($ids as $uid) {
        if (isset($users[$uid]) && !isset($hidden[$uid]) && !in_array($sender, blockedIds($users[$uid]), true)) {
            $visible[$uid] = $users[$uid];
        }
    }
    return $visible;
}

function chatDeliverySettings(Context $ctx, array $ids, array $opts, string $sender = ""): array
{
    $db = $ctx->db;
    $cfg = $db->deploymentConfigurations->findOne(
        ["_id" => "deployment-configuration"],
        $opts + ["projection" => ["branding" => 1, "firebase.active" => 1]],
    );
    $brand = $cfg["branding"] ?? [];
    $firebase = !$ctx->demo && (($cfg["firebase"]["active"] ?? false) === true || firebaseEnabled());
    $huawei = !$ctx->demo && huaweiCredentials() !== null;
    $enabled = $firebase || $huawei;
    $profiles = $sender !== "" || $enabled ? deliveryUsers($db, $ids, $sender, $enabled, $opts) : [];
    if ($sender !== "") {
        $ids = array_map(fn($u) => text($u, "accountUserId") !== "" ? text($u, "accountUserId") : $u["userId"], $profiles);
    }
    $spaces = [];
    foreach ($profiles as $profile) {
        $space = text($profile, "workspaceGroupId");
        if ($space !== "") $spaces[$space] = $space;
    }
    $snapshot = array_fill_keys($ids, new \stdClass());
    if ($enabled) {
        $missing = array_values(array_diff($ids, array_keys($profiles)));
        if ($missing) {
            $profiles += deliveryUsers($db, $missing, $sender, true, $opts);
        }
        foreach ($profiles as $u) {
            if (!isset($snapshot[$u["userId"]])) {
                continue;
            }
            $snapshot[$u["userId"]] = deliveryDevices($u, $firebase, $huawei);
        }
    }
    return [$brand, $snapshot, $firebase || $huawei, count($spaces) === 1 ? current($spaces) : ""];
}

function notifyAccess(Context $ctx, array $opts, array $row, string $actor, array $peer): void
{
    $account = text($peer, "accountUserId");
    $ids = [$account !== "" ? $account : $peer["userId"]];
    $settings = chatDeliverySettings($ctx, $ids, $opts);
    [$brand] = $settings;
    $logo = text($brand, "logoUrl");
    $kind = "contact-chat-" . ($row["status"] === "pending" ? "requested" : $row["status"]);
    $key = "notification.kind." . $kind;
    $previous = $row["version"] ? (string) ($row["version"] - 1) : "null";
    $token = "contact-access:" . hash("sha256", $row["_id"] . "@" . $previous);
    $space = text($peer, "workspaceGroupId");
    $operation = "operation:" . hash("sha256", $space !== "" ? $space . ":" . $token : $token);
    $payload = [
        "type" => $kind, "entityType" => "contact", "entityId" => $row["_id"], "recipientScope" => "users",
        "notification_title_key" => $key . ".title", "notification_message_key" => $key . ".message",
        "senderUserId" => $actor, "contactUserId" => $actor, "requestVersion" => (string) $row["version"],
        ...notificationBrand($brand),
        "title" => text($brand, "productName") ?: "MyScoutee", "body" => $key . ".message",
        "url" => "/game", "icon" => $logo, "badge" => $logo, "tag" => $kind . "-" . $row["_id"],
    ];
    if ($space !== "") {
        $payload["workspaceGroupId"] = $space;
    }
    $ts = $row["decidedAtIso"] ?? $row["requestedAtIso"];
    storeChatAlert($ctx, $settings, $ids, $actor, $row["_id"], $ts, $payload, $opts, $operation);
}

function chatQuery(array $values): string
{
    return str_replace("%7E", "~", http_build_query($values, "", "&"));
}

function mergePendingChatAlert(
    object $rows, string $collapse, int $threshold, array $ids, array $snapshot, string $sender, string $now,
): ?array {
    $window = pushParameter("COLLAPSE_WINDOW_SECONDS", 300, 0, 86400);
    $since = jobStamp((float) (new \DateTimeImmutable($now))->format("U.v") - $window);
    $old = $rows->findOne(
        ["collapseKey" => $collapse, "status" => "pending", "createdDate" => ['$gte' => $since]],
        ["sort" => ["createdDate" => 1]],
    );
    if (!$old) return null;
    $fields = [
        "updatedDate" => $now, "updatedUser" => ['$literal' => $sender], "pendingCounterTracked" => true,
        "nextRetryAt" => ($old["nextRetryAt"] ?? "") ?: $now,
        "recipientUserIds" => ['$setUnion' => [['$ifNull' => ['$recipientUserIds', []]], ['$literal' => $ids]]],
    ];
    if (isset($old["firebaseDeliveryRequested"])) {
        foreach ($old["recipientUserIds"] ?? [] as $uid) unset($snapshot[$uid]);
        $fields["firebaseDevices"] = ['$mergeObjects' => [
            ['$literal' => (object) $snapshot], ['$ifNull' => ['$firebaseDevices', (object) []]],
        ]];
    }
    $stages = [['$set' => $fields]];
    if (($old["deliveryStrategy"] ?? "") !== "topic") {
        $stages[] = ['$set' => ["deliveryStrategy" => ['$cond' => [
            ['$gte' => [['$size' => '$recipientUserIds'], $threshold]], "multicast", "direct",
        ]]]];
    }
    return $rows->findOneAndUpdate(
        ["_id" => $old["_id"], "status" => "pending"], $stages,
        ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
    );
}

function storeChatAlert(
    Context $ctx, array $settings, array $ids, string $sender, string $cid, string $ts,
    array $payload, array $opts = [], ?string $operation = null,
): void {
    $db = $ctx->db;
    [, $snapshot, $enabled] = $settings;
    if (isset($payload["workspaceGroupId"])) {
        $payload["url"] .= (str_contains($payload["url"], "?") ? "&" : "?")
            . chatQuery(["workspaceGroupId" => $payload["workspaceGroupId"]]);
    }
    $entity = $payload["entityType"] ?? "chat";
    ["title" => $title, "body" => $body, "url" => $url, "icon" => $icon, "badge" => $logo] = $payload;
    ksort($payload);
    $hash = hash("sha256", implode("\n", array_map(fn($k) => $k . "=" . $payload[$k], array_keys($payload))));
    $common = [
        "payload" => $payload,
        "title" => $title,
        "createdDate" => $ts,
        "updatedDate" => $ts,
        "createdUser" => $sender,
        "updatedUser" => $sender,
    ];
    $threshold = pushParameter("MULTICAST_THRESHOLD", 3, 1, 1000);
    $collapse = $operation ?? "chat-message:chat:" . $cid . ":chat-members:" . $hash;
    $merged = $operation === null
        ? mergePendingChatAlert($db->notificationOutbox, $collapse, $threshold, $ids, $snapshot, $sender, $ts)
        : null;
    if ($merged) {
        $id = $merged["_id"];
        $sync = ($merged["syncKey"] ?? "") ?: (string) $id;
    } else {
        $id = $operation ?? new ObjectId();
        $sync = $operation ?? uuid();
        $db->notificationOutbox->insertOne(
            $common + [
                "_id" => $id,
                "syncKey" => $sync,
                "notificationType" => $payload["type"],
                "entityType" => $entity,
                "entityId" => $cid,
                "recipientScope" => $payload["recipientScope"] ?? "chat-members",
                "recipientUserIds" => $ids,
                "deliveryStrategy" => count($ids) >= $threshold ? "multicast" : "direct",
                "firebaseDevices" => (object) $snapshot,
                "firebaseDeliveryRequested" => $enabled,
                "body" => $body,
                "clickUrl" => $url,
                "iconUrl" => $icon,
                "badgeUrl" => $logo,
                "tag" => $payload["tag"],
                "payloadHash" => $hash,
                "collapseKey" => $collapse,
                "status" => "pending",
                "pendingCounterTracked" => true,
                "retryCount" => 0,
                "nextRetryAt" => $ts,
                "tokenSuccessCount" => 0,
                "tokenFailureCount" => 0,
            ],
            $opts,
        );
    }
    $updates = [];
    foreach ($ids as $uid) {
        $updates[] = [
            "updateOne" => [
                ["syncKey" => $sync . ":" . $uid],
                [
                    '$setOnInsert' => $common + [
                        "outboxId" => (string) $id,
                        "recipientUserId" => $uid,
                        "kind" => $payload["type"],
                        "category" => "chat",
                        "message" => $body,
                        "sourceType" => $entity,
                        "sourceId" => $cid,
                        "actionPath" => $url,
                        "senderUserId" => $sender,
                        "revision" => 1,
                        "occurrenceCount" => 1,
                    ],
                ],
                ["upsert" => true],
            ],
        ];
    }
    $result = $db->userNotifications->bulkWrite($updates, $opts + ["ordered" => false]);
    if ($merged) $ids = array_values(array_intersect_key($ids, $result->getUpsertedIds()));
    if (!$ids) return;
    $db->users->updateMany(["userId" => ['$in' => $ids]], ['$inc' => ["activities.notifications" => 1]], $opts);
}
