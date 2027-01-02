<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\Operation\FindOneAndUpdate;
use GuzzleHttp\Client;

function pushOption(string $key, int $default, int $low = -2147483648, int $high = 2147483647,
    string $prefix = "NOTIFICATIONS_OUTBOX_"): int
{
    $value = getenv($prefix . $key);
    if (!preg_match('/^[+-]?[0-9]+$/D', (string) $value)) return $default;
    $n = (int) $value;
    return $n >= $low && $n <= $high ? $n : $default;
}
function pushParameter(string $key, int $fallback, int $low, int $high): int
{
    return pushOption($key, min($high, max($low, $fallback)), $low, $high, "MYSCOUTEE_NOTIFICATIONS_");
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
function huaweiResponse(\Psr\Http\Message\ResponseInterface $response): array
{
    $body = $response->getBody()->read(1048577);
    if ($response->getStatusCode() !== 200 || strlen($body) > 1048576) {
        throw new \RuntimeException("Invalid Huawei response");
    }
    return json_decode($body, true, flags: JSON_THROW_ON_ERROR);
}
function huaweiPush(string $token, array $item, ?Client $client = null): bool
{
    static $grant = null;
    $credentials = huaweiCredentials();
    if ($credentials === null) throw new \RuntimeException("Huawei unavailable");
    [$app, $secret] = $credentials;
    $client ??= new Client(["allow_redirects" => false, "timeout" => 10]);
    $now = time();
    if ($grant === null || $grant["credentials"] !== $credentials || $grant["renew"] <= $now) {
        $auth = huaweiResponse($client->post("https://oauth-login.cloud.huawei.com/oauth2/v3/token", [
            "form_params" => ["grant_type" => "client_credentials", "client_id" => $app, "client_secret" => $secret],
        ]));
        $access = $auth["access_token"] ?? null;
        $expires = $auth["expires_in"] ?? null;
        if (!is_string($access) || trim($access) === "" || preg_match('/\p{Cc}/u', $access) ||
            !(is_int($expires) || is_string($expires)) || !ctype_digit((string) $expires) ||
            $expires < 1 || $expires > 2147483647) {
            throw new \RuntimeException("Invalid Huawei grant");
        }
        $grant = ["credentials" => $credentials, "access" => $access, "renew" => $now + max(0, $expires - 60)];
    }
    $access = $grant["access"];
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
        "http_errors" => false,
        "json" => $payload,
    ]);
    if ($sent->getStatusCode() === 401) $grant = null;
    $result = huaweiResponse($sent);
    $code = $result["code"] ?? null;
    if ($code === "80000000") return true;
    if ($code === "80300007") return false;
    if ($code === "80200001") $grant = null;
    if ($code === "80100000") {
        $report = json_decode(text($result, "msg"), false, flags: JSON_THROW_ON_ERROR);
        $invalid = $report->illegal_tokens ?? null;
        if (($report->failure ?? null) === 1 && ($report->success ?? null) === 0 &&
            is_array($invalid) && $invalid &&
            array_all($invalid, static fn($value) => $value === $token)) return false;
    }
    throw new \RuntimeException("Huawei rejected delivery");
}
function pushPayload(array $item): array
{
    $data = array_filter($item["payload"] ?? [], "is_string");
    $kind = text($item, "notificationType");
    $first = static function (string ...$values): string {
        foreach ($values as $value) {
            if ($value !== "") return $value;
        }
        return "";
    };
    $logo = $first(text($data, "productLogoUrl"), text($data, "product_logo_url"));
    $image = static function (string $key) use ($item, $data, $first, $logo): string {
        $value = $first(text($item, $key . "Url"), text($data, $key));
        return $value === "" || preg_match("~^/?assets/logo/heart\\.(png|webp)$~iD", $value) ? $logo : $value;
    };
    $title = $first(text($item, "title"), text($data, "title"), text($data, "productName"), text($data, "product_name"));
    $body = $first(text($item, "body"), text($data, "body"), "You have a new notification.");
    $url = $first(text($item, "clickUrl"), text($data, "url"), "/game");
    $tag = $first(text($item, "tag"), text($data, "tag"), $kind);
    $icon = $image("icon");
    $badge = $image("badge");
    unset($data["icon"], $data["badge"]);
    $fields = compact("title", "url", "tag", "icon", "badge") + ["type" => $kind, "body" => text($item, "body")];
    $data = array_filter($fields, static fn($value) => $value !== "") + $data;
    $webpush = [
        "data" => $data,
        "headers" => ["Urgency" => preg_match("/chat|invite|asset-review/", $kind) ? "high" : "normal"],
        "fcm_options" => ["link" => $url],
        "notification" => compact("title", "body", "icon", "badge", "tag") + ["timestamp" => (int)(microtime(true) * 1000)],
    ];
    return compact("data", "webpush");
}
function appleAlert(array $message, string $token): array
{
    $alert = $message["webpush"]["notification"];
    return ["token" => $token, "data" => $message["data"], "apns" => [
        "headers" => ["apns-push-type" => "alert", "apns-priority" => "10"],
        "payload" => ["aps" => ["alert" => ["title" => $alert["title"], "body" => $alert["body"]], "sound" => "default"]],
    ]];
}
function dispatchPush(Database $db, array $item, array $claim, ?\Redis $redis = null, ?Firebase $fcm = null, ?Client $huawei = null): array
{
    $message = pushPayload($item);
    $data = $message["data"];
    $topic = text($item, "topicName");
    if (($item["deliveryStrategy"] ?? "") === "topic" && $topic !== "") {
        ($fcm ?? messaging($db))->send(["topic" => preg_replace("~^/topics/~", "", $topic)] + $message);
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
    $failed = [];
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
            $accepted = true;
            $provider = str_starts_with($addr, "hms:") ? "hms" : (str_starts_with($addr, "ios:") ? "ios" : "firebase");
            if (isset($failed[$provider])) continue;
            try {
                if ($provider === "hms") {
                    $accepted = huaweiPush($token, $message["webpush"]["notification"], $huawei);
                    $invalid = !$accepted;
                } else {
                    $fcm ??= messaging($db);
                    $payload = $provider === "ios" ? appleAlert($message, $token) : ["token" => $token] + $message;
                    try {
                        $fcm->send($payload);
                        $invalid = false;
                    } catch (FirebaseDeliveryFailure $failureResponse) {
                        $accepted = false;
                        $invalid = $failureResponse->invalidDevice;
                    }
                }
            } catch (\Throwable $error) {
                $failed[$provider] = $error;
                continue;
            }
            if ($accepted) {
                $success++;
            } else {
                $failure++;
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
            if ($invalid) removeRejectedDevice($db, $u["userId"], (string) $device, $addr);
        }
    }
    if ($failed) throw $failed[array_key_first($failed)];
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
    $start = pushParameter("FIREBASE_WINDOW_START_HOUR", pushOption("DELIVERY_WINDOW_START_HOUR", 0, 0, 24), 0, 23);
    $end = pushParameter("FIREBASE_WINDOW_END_HOUR", pushOption("DELIVERY_WINDOW_END_HOUR", 24, 0, 24), 0, 24);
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
            if ($n < pushParameter("MAX_RETRIES", max(1, pushOption("MAX_RETRIES", 5)), 0, 20)) {
                $seconds = pushParameter("INITIAL_BACKOFF_SECONDS", intdiv(pushOption("RETRY_BASE_MS", 60000), 1000), 1, 86400);
                $fields["status"] = "pending";
                $fields["nextRetryAt"] = jobStamp(
                    microtime(true) + ($seconds << min($n - 1, 8)),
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
