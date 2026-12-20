<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\BSON\ObjectId;
function presence(Context $ctx, string $cid, string $command, string ...$args): array|int
{
    static $lua;
    $lua ??= file_get_contents(dirname(__DIR__, 3) . "/resources/chat/presence.lua");
    $key = "activities:chat:presence:" . ($ctx->demo ? "demo:" : "real:") . $cid;
    return $ctx->server->redis->eval($lua, [$key, $command, ...$args], 1);
}
function pushDevices(array $user): \Generator
{
    $loc = $user["locationCoordinates"] ?? [];
    foreach (["latitude", "longitude"] as $field) {
        if (!is_numeric($loc[$field] ?? null) || !is_finite((float) $loc[$field])) {
            return;
        }
    }
    foreach ($user["devices"] ?? [] as $d) {
        if (($d["notificationsEnabled"] ?? null) !== true) {
            continue;
        }
        $token = text($d, "firebaseToken");
        if (text($d, "huaweiToken")) {
            $token = "hms:" . text($d, "huaweiToken");
        } elseif ($token && text($d, "platform") === "ios-native") {
            $token = "ios:" . $token;
        }
        if ($token) {
            yield text($d, "deviceId") => $token;
        }
    }
}
function notifyChat(Context $ctx, string $cid, array $copies, array $v): void
{
    $sender = $v["senderId"];
    $members = [];
    foreach ($copies as $c) {
        foreach ([$c["ownerUserId"], ...$c["memberIds"] ?? []] as $uid) {
            if ($uid && $uid !== $sender) {
                $members[$uid] = $uid;
            }
        }
    }
    if (!$members || $v["senderGender"] === "system") {
        return;
    }
    $ids = presence($ctx, $cid, "offline", ...array_values($members));
    if (!$ids) {
        return;
    }
    $db = $ctx->db;
    $cfg = $db->deploymentConfigurations->findOne(
        ["_id" => "deployment-configuration"],
        ["projection" => ["branding" => 1, "firebase.active" => 1]],
    );
    $brand = $cfg["branding"] ?? [];
    $firebase = !$ctx->demo && (!empty($cfg["firebase"]["active"]) || getenv("FIREBASE_ENABLED") === "true");
    $huawei =
        !$ctx->demo &&
        preg_match('/^\d+$/D', getenv("HUAWEI_PUSH_CLIENT_ID") ?: "") &&
        getenv("HUAWEI_PUSH_CLIENT_SECRET");
    $snapshot = array_fill_keys($ids, new \stdClass());
    if ($firebase || $huawei) {
        foreach (
            $db->users->find(
                ["userId" => ['$in' => $ids]],
                ["projection" => ["userId" => 1, "devices" => 1, "locationCoordinates" => 1]],
            )
            as $u
        ) {
            $tokens = [];
            foreach (pushDevices($u) as $key => $token) {
                if (str_starts_with($token, "hms:") ? $huawei : $firebase) {
                    $tokens[$key] = hash("sha256", $token);
                }
            }
            $snapshot[$u["userId"]] = (object) $tokens;
        }
    }
    $name = $v["senderName"];
    $mid = $v["id"];
    $ts = $v["sentAtIso"];
    $title = text($copies[0], "title") ?: $name;
    $content = $v["text"];
    if (!$title || !$content) {
        $labels = catalog($ctx)->load("en")["data"];
        $title = $title ?: $labels["notification.source.chat"];
        $content = $content ?: $labels["chat.message"];
    }
    $raw = iconv("UTF-8", "UTF-16LE", $content);
    $body =
        ($name ? $name . ": " : "") .
        (strlen($raw) > 280 ? iconv("UTF-16LE", "UTF-8//IGNORE", substr($raw, 0, 274)) . "..." : $content);
    $url = "/game?" . http_build_query(["chatId" => $cid, "messageId" => $mid]);
    $logo = text($brand, "logoUrl");
    $icon = $v["senderImageUrl"] ?: $logo;
    $payload = [
        "chatId" => $cid,
        "messageId" => $mid,
        "senderId" => $sender,
        "senderName" => $name,
        "chatTitle" => $title,
        "text" => $v["text"],
        "timestampMillis" => new \DateTimeImmutable($ts)->format("Uv"),
        "notification_title_key" => "notification.kind.chat-message.title",
        "notification_message_key" => "notification.kind.chat-message.message",
        "productName" => text($brand, "productName"),
        "productLogoUrl" => $logo,
        "productBrandingRevision" => (string) ($brand["revision"] ?? 0),
        "type" => "chat-message",
        "title" => $title,
        "body" => $body,
        "url" => $url,
        "tag" => "chat-" . $cid,
        "icon" => $icon,
        "badge" => $logo,
    ];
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
    $id = new ObjectId();
    $sync = uuid();
    $db->notificationOutbox->insertOne(
        $common + [
            "_id" => $id,
            "syncKey" => $sync,
            "notificationType" => "chat-message",
            "entityType" => "chat",
            "entityId" => $cid,
            "recipientScope" => "chat-members",
            "recipientUserIds" => $ids,
            "deliveryStrategy" => count($ids) >= 3 ? "multicast" : "direct",
            "firebaseDevices" => (object) $snapshot,
            "firebaseDeliveryRequested" => $firebase || $huawei,
            "body" => $body,
            "clickUrl" => $url,
            "iconUrl" => $icon,
            "badgeUrl" => $logo,
            "tag" => "chat-" . $cid,
            "payloadHash" => $hash,
            "collapseKey" => "chat-message:chat:" . $cid . ":chat-members:" . $hash,
            "status" => "pending",
            "pendingCounterTracked" => true,
            "retryCount" => 0,
            "nextRetryAt" => $ts,
            "tokenSuccessCount" => 0,
            "tokenFailureCount" => 0,
        ],
    );
    $updates = [];
    foreach ($ids as $uid) {
        $updates[] = [
            "updateOne" => [
                ["syncKey" => $sync . ":" . $uid],
                [
                    '$setOnInsert' => $common + [
                        "outboxId" => (string) $id,
                        "recipientUserId" => $uid,
                        "kind" => "chat-message",
                        "category" => "chat",
                        "message" => $body,
                        "sourceType" => "chat",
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
    $db->userNotifications->bulkWrite($updates, ["ordered" => false]);
    $db->users->updateMany(["userId" => ['$in' => $ids]], ['$inc' => ["activities.notifications" => 1]]);
}
