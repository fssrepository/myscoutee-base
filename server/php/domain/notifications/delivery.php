<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\Operation\FindOneAndUpdate;
use GuzzleHttp\Client;

function pushOption(string $key, int $default): int
{
    $value = getenv("NOTIFICATIONS_OUTBOX_" . $key);
    return is_numeric($value) ? (int) $value : $default;
}
function messaging(Database $db): Firebase
{
    $f =
        $db->deploymentConfigurations->findOne(
            ["_id" => "deployment-configuration"],
            ["projection" => ["firebase" => 1]],
        )["firebase"] ?? [];
    if (!empty($f["active"])) {
        return new Firebase(
            $f["projectId"],
            unseal("firebase-messaging-credential", $f["messagingCredentialEnvelope"]),
        );
    }
    $prod = getenv("SPRING_PROFILES_ACTIVE") === "prod";
    if ((getenv("FIREBASE_ENABLED") ?: ($prod ? "true" : "false")) !== "true") {
        throw new \RuntimeException("Messaging is disabled");
    }
    $raw = file_get_contents(
        getenv("FIREBASE_SERVICE_ACCOUNT_PATH") ?:
        ($prod
            ? "/run/secrets/firebase-service-account.json"
            : "../../secrets/firebase-service-account.json"),
    );
    return new Firebase(json_decode($raw, true, flags: JSON_THROW_ON_ERROR)["project_id"], $raw);
}
function huaweiPush(string $token, array $item): bool
{
    $app = getenv("HUAWEI_PUSH_CLIENT_ID") ?: "";
    if (!preg_match('/^\d+$/D', $app)) {
        throw new \RuntimeException("Huawei unavailable");
    }
    $client = new Client(["allow_redirects" => false, "timeout" => 10]);
    $auth = $client->post("https://oauth-login.cloud.huawei.com/oauth2/v3/token", [
        "form_params" => [
            "grant_type" => "client_credentials",
            "client_id" => $app,
            "client_secret" => getenv("HUAWEI_PUSH_CLIENT_SECRET"),
        ],
    ]);
    $access = json_decode((string) $auth->getBody(), true, flags: JSON_THROW_ON_ERROR)["access_token"];
    $payload = [
        "validate_only" => false,
        "message" => [
            "token" => [$token],
            "android" => [
                "notification" => [
                    "title" => $item["title"],
                    "body" => $item["body"],
                    "click_action" => ["type" => 3],
                    "foreground_show" => false,
                ],
            ],
        ],
    ];
    $sent = $client->post("https://push-api.cloud.huawei.com/v1/" . $app . "/messages:send", [
        "headers" => ["Authorization" => "Bearer " . $access],
        "json" => $payload,
    ]);
    $code = json_decode((string) $sent->getBody(), true, flags: JSON_THROW_ON_ERROR)["code"];
    if (!in_array($code, ["80000000", "80300007"], true)) {
        throw new \RuntimeException("Huawei rejected delivery");
    }
    return $code === "80000000";
}
function dispatchPush(Database $db, array $item, array $claim, ?\Redis $redis = null): array
{
    $data = array_map(
        "strval",
        array_filter(
            [
                "type" => text($item, "notificationType"),
                "title" => text($item, "title"),
                "body" => text($item, "body"),
            ] +
                ($item["payload"] ?? []),
        ),
    );
    $topic = text($item, "topicName");
    if (($item["deliveryStrategy"] ?? "") === "topic" && $topic !== "") {
        messaging($db)->send(["topic" => $topic, "data" => $data]);
        return [1, 0];
    }
    $snapshot = $item["firebaseDevices"] ?? (isset($item["firebaseDeliveryRequested"]) ? [] : null);
    if ($snapshot !== null) {
        $ids = array_map("strval", array_keys(array_filter($snapshot)));
    } else {
        $ids = array_values(array_unique(profileStrings($item["recipientUserIds"] ?? [])));
        if ($ids && ($item["notificationType"] ?? "") === "chat-message") {
            $room = text($item, "entityId");
            if ($room === "") $room = text($item["payload"] ?? [], "chatId");
            if ($room !== "" && $redis !== null) $ids = roomPresence($redis, false, $room, "offline", ...$ids);
        }
    }
    $done = array_fill_keys($item["completedPushHashes"] ?? [], true);
    $success = $item["tokenSuccessCount"] ?? 0;
    $failure = $item["tokenFailureCount"] ?? 0;
    if (!$ids) return [$success, $failure];
    if (($success || $failure) && !$done) {
        throw new \RuntimeException("Missing delivery checkpoint");
    }
    $fcm = null;
    $sender = $data["senderUserId"] ?? ($data["actorUserId"] ?? ($item["createdUser"] ?? ""));
    foreach (deliveryUsers($db, $ids, $sender) as $u) {
        foreach (pushDevices($u) as $device => $addr) {
            $key = hash("sha256", $addr);
            if (
                isset($done[$key]) ||
                ($snapshot !== null
                    ? ($snapshot[$u["userId"]][$device] ?? null) !== $key
                    : preg_match("/^(hms|ios):/", $addr))
            ) {
                continue;
            }
            $token = preg_replace("/^(hms|ios):/", "", $addr);
            $valid = true;
            if (str_starts_with($addr, "hms:")) {
                $valid = huaweiPush($token, $item);
            } else {
                $fcm ??= messaging($db);
                $payload = ["token" => $token, "data" => $data];
                if (str_starts_with($addr, "ios:")) {
                    $payload["notification"] = ["title" => text($data, "title"), "body" => text($data, "body")];
                }
                try {
                    $fcm->send($payload);
                } catch (UnregisteredDevice) {
                    $valid = false;
                }
            }
            if ($valid) {
                $success++;
            } else {
                $failure++;
                removeRejectedDevice($db, $u["userId"], (string) $device, $addr);
            }
            $done[$key] = true;
            if (
                !$db->notificationOutbox
                    ->updateOne($claim, [
                        '$addToSet' => ["completedPushHashes" => $key],
                        '$set' => ["tokenSuccessCount" => $success, "tokenFailureCount" => $failure],
                    ])
                    ->getMatchedCount()
            ) {
                throw new \RuntimeException("Delivery lease changed");
            }
        }
    }
    return [$success, $failure];
}
function deliverNotifications(Database $db, bool $demo, float $at, ?\Redis $redis = null): int
{
    $rows = $db->notificationOutbox;
    $ts = jobStamp($at);
    $rows->updateMany(
        ["baseGroupId" => null, "status" => "running", "lockedUntil" => ['$lte' => $ts]],
        ['$set' => ["status" => "pending"], '$unset' => ["lockedUntil" => ""]],
    );
    $due = [
        "baseGroupId" => null,
        "status" => "pending",
        '$and' => array_map(fn($k) => ['$or' => [[$k => null], [$k => ['$lte' => $ts]]]], [
            "nextRetryAt",
            "lockedUntil",
        ]),
    ];
    $hour = (int) date("G", (int) $at);
    $start = pushOption("DELIVERY_WINDOW_START_HOUR", 0);
    $end = pushOption("DELIVERY_WINDOW_END_HOUR", 24);
    if (!($start < $end ? $hour >= $start && $hour < $end : $hour >= $start || $hour < $end)) {
        $due["firebaseDeliveryRequested"] = false;
    }
    $count = 0;
    foreach (
        $rows->find($due, [
            "projection" => ["_id" => 1],
            "sort" => ["createdDate" => 1],
            "limit" => min(500, max(1, pushOption("BATCH_SIZE", 50))),
        ])
        as $row
    ) {
        if (!isset($row["_id"]) || $row["_id"] === "") continue;
        $lock = [
            "status" => "running",
            "startedDate" => $ts,
            "updatedDate" => $ts,
            "lockedUntil" => jobStamp(microtime(true) + max(1000, pushOption("LEASE_MS", 300000)) / 1000),
        ];
        $item = $rows->findOneAndUpdate(
            $due + ["_id" => $row["_id"]],
            ['$set' => $lock],
            ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
        );
        if (!$item) {
            continue;
        }
        $claim = ["_id" => $row["_id"], "status" => "running", "lockedUntil" => $lock["lockedUntil"]];
        $fields = ["pendingCounterTracked" => false];
        $unset = ["lockedUntil" => ""];
        try {
            [$ok, $bad] =
                $demo || ($item["firebaseDeliveryRequested"] ?? true) === false
                    ? [0, 0]
                    : dispatchPush($db, $item, $claim, $redis);
            $fields += [
                "status" => "sent",
                "sentDate" => now(),
                "tokenSuccessCount" => $ok,
                "tokenFailureCount" => $bad,
            ];
            $unset += ["lastError" => "", "completedPushHashes" => ""];
        } catch (\Throwable) {
            $n = ($item["retryCount"] ?? 0) + 1;
            $fields += [
                "status" => "failed",
                "retryCount" => $n,
                "nextRetryAt" => null,
                "lastError" => "Push delivery failed.",
            ];
            if ($n < pushOption("MAX_RETRIES", 5)) {
                $fields["status"] = "pending";
                $fields["nextRetryAt"] = jobStamp(
                    microtime(true) + (max(1000, pushOption("RETRY_BASE_MS", 60000)) << min($n - 1, 8)) / 1000,
                );
                $fields["pendingCounterTracked"] = !empty($item["pendingCounterTracked"]);
            }
        }
        $fields["updatedDate"] = now();
        $rows->updateOne($claim, ['$set' => $fields, '$unset' => $unset]);
        $count++;
    }
    return $count;
}
