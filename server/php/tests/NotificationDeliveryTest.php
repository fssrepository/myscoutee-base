<?php
declare(strict_types=1);
namespace MyScoutee;
use GuzzleHttp\{Client, HandlerStack, Middleware};
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatDatabase.php";
require __DIR__ . "/support/ChatPresence.php";

$payload = ["product_name" => " Community ", "product_logo_url" => "/brand.png", "custom" => "kept",
    "icon" => "/assets/logo/heart.webp", "badge" => "assets/logo/heart.png"];
$item = ["notificationType" => "chat-message", "payload" => $payload];
$message = pushPayload($item);
$web = $message["webpush"];
$data = $message["data"];
if ($item["payload"] !== $payload || $data["custom"] !== "kept" || isset($data["body"]) ||
    $data["icon"] !== "/brand.png" || $data["badge"] !== "/brand.png" || $web["headers"]["Urgency"] !== "high" ||
    $web["fcm_options"]["link"] !== "/game" || $web["notification"]["timestamp"] <= 0 ||
    $web["notification"]["tag"] !== "chat-message") throw new \RuntimeException("Lost saved notification branding");
$apple = appleAlert($message, "device")["apns"];
if ($apple["headers"]["apns-priority"] !== "10" ||
    $apple["payload"]["aps"]["alert"] !== ["title" => "Community", "body" => "You have a new notification."])
    throw new \RuntimeException("Incorrect APNs alert");
$news = pushPayload(["notificationType" => "news", "title" => "News", "body" => "0", "iconUrl" => "/article.webp",
    "clickUrl" => "/news", "tag" => "release"]);
if ($news["webpush"]["headers"]["Urgency"] !== "normal" || $news["data"]["title"] !== "News" ||
    $news["data"]["body"] !== "0" || $news["data"]["icon"] !== "/article.webp" ||
    $news["data"]["tag"] !== "release" || $news["data"]["url"] !== "/news" ||
    pushPayload([])["data"] !== ["url" => "/game"]) throw new \RuntimeException("Incorrect explicit push content");

$mock = new MockHandler();
$stack = HandlerStack::create($mock);
$requests = [];
$stack->push(Middleware::history($requests));
$client = new Client(["handler" => $stack]);
$send = static fn() => huaweiPush("phone", ["title" => "News", "body" => "Hello"], $client);
$rejected = static function () use ($send) {
    try {
        $send();
    } catch (\RuntimeException) {
        return;
    }
    throw new \RuntimeException("Accepted invalid Huawei response");
};
$reply = static fn(array $data) => new Response(200, [], json_encode($data, JSON_THROW_ON_ERROR));
putenv("HUAWEI_PUSH_CLIENT_SECRET= ");
foreach (["-", " 123 "] as $app) {
    putenv("HUAWEI_PUSH_CLIENT_ID=" . $app);
    $rejected();
}
if ($requests) throw new \RuntimeException("Unconfigured Huawei client contacted provider");
putenv("HUAWEI_PUSH_CLIENT_SECRET= private&secret ");
$auth = ["access_token" => "old", "expires_in" => "3600"];
$ok = static fn() => $reply(["code" => "80000000"]);
foreach ([[], ["access_token" => " "], ["access_token" => "x\n"], ["expires_in" => true],
    ["expires_in" => "x"], ["expires_in" => 0], ["expires_in" => 2147483648]] as $bad) {
    $mock->append($reply($bad ? $bad + $auth : []));
    $rejected();
}
$mock->append(new Response(200, [], str_repeat("x", 1048577)), new Response(201));
$rejected();
$rejected();
$requests = [];
$mock->append($reply(["expires_in" => 60] + $auth), $ok(), $reply($auth), $ok(), $reply(["code" => "80300007"]));
if (!$send() || !$send() || $send() || count($requests) !== 5 ||
    (string)$requests[0]["request"]->getBody() !== "grant_type=client_credentials&client_id=123&client_secret=private%26secret" ||
    $requests[1]["request"]->getHeaderLine("Authorization") !== "Bearer old" ||
    json_decode((string)$requests[1]["request"]->getBody(), true)["message"]["token"] !== ["phone"])
    throw new \RuntimeException("Incorrect Huawei grant or device");
$report = ["failure" => 1, "success" => 0, "illegal_tokens" => ["phone"]];
foreach ([["failure" => 2], ["success" => 1], ["illegal_tokens" => null], ["illegal_tokens" => []],
          ["illegal_tokens" => ["other"]]] as $bad) {
    $mock->append($reply(["code" => "80100000", "msg" => json_encode($bad + $report)]));
    $rejected();
}
$mock->append($reply(["code" => "80100000", "msg" => json_encode($report)]));
if ($send()) throw new \RuntimeException("Rejected token accepted");
foreach ([$reply(["code" => "80200001"]), new Response(401)] as $failure) {
    $mock->append($failure, $reply(["access_token" => "new"] + $auth), $ok());
    $rejected();
    if (!$send() || end($requests)["request"]->getHeaderLine("Authorization") !== "Bearer new")
        throw new \RuntimeException("Huawei grant not renewed");
}
putenv("HUAWEI_PUSH_CLIENT_ID");
putenv("HUAWEI_PUSH_CLIENT_SECRET");

$mock = new MockHandler();
$stack = HandlerStack::create($mock);
$requests = [];
$stack->push(Middleware::history($requests));
$fcm = new Firebase("mock", '{"type":"service_account","client_email":"mock@example.org"}');
foreach (["client" => new Client(["handler" => $stack]), "token" => "mock", "expires" => time() + 600] as $field => $value) {
    (new \ReflectionProperty($fcm, $field))->setValue($fcm, $value);
}
$firebase = new ChatDatabase([]);
$config = $firebase->deploymentConfigurations = new class {
    public ?array $value = null;
    public function findOne(): ?array { return $this->value; }
};
$key = tempnam(sys_get_temp_dir(), "notification-key-");
$account = tempnam(sys_get_temp_dir(), "notification-fcm-");
try {
    putenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH=$key");
    file_put_contents($key, str_repeat("a", 64));
    $raw = '{"type":"service_account","project_id":"mock","client_email":"mock@example.org"}';
    file_put_contents($account, $raw);
    putenv("FIREBASE_SERVICE_ACCOUNT_PATH=$account");
    putenv("FIREBASE_ENABLED=true");
    messaging($firebase);
    putenv("FIREBASE_ENABLED=false");
    try {
        messaging($firebase);
        throw new \RuntimeException("Disabled messaging accepted");
    } catch (\RuntimeException $error) {
        if ($error->getMessage() !== "Messaging is disabled") throw $error;
    }
    $config->value = ["firebase" => ["active" => true, "projectId" => "mock",
        "messagingCredentialEnvelope" => seal("firebase-messaging-credential", $raw)]];
    messaging($firebase);
    $config->value["firebase"]["active"] = "false";
    try {
        messaging($firebase);
        throw new \RuntimeException("String flag enabled messaging");
    } catch (\RuntimeException $error) {
        if ($error->getMessage() !== "Messaging is disabled") throw $error;
    }
} finally {
    unlink($key);
    unlink($account);
    putenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH");
    putenv("FIREBASE_SERVICE_ACCOUNT_PATH");
    putenv("FIREBASE_ENABLED");
}
$users = $firebase->users = new class {
    public array $user = ["userId" => "owner", "locationCoordinates" => ["latitude" => 1, "longitude" => 2]];
    public array $removed = [];
    public function find(): array { return [$this->user]; }
    public function updateOne(array $filter, array $update): void
    {
        if ($filter !== ["userId" => "owner"]) throw new \RuntimeException("Cleanup must be scoped to owner");
        $this->removed[] = $update['$pull']["devices"];
    }
};
$records = $firebase->notificationOutbox = new class {
    public bool $held = true;
    public array $updates = [];
    public function updateOne(array $claim, array $update): self
    {
        if ($claim !== ["lockedUntil" => "lease"]) throw new \RuntimeException("Missing lease");
        $this->updates[] = $update;
        return $this;
    }
    public function getMatchedCount(): int { return (int)$this->held; }
};
foreach (["ok", "gone", "invalid", "other", "ok", "retry"] as $i => $value) {
    $users->user["devices"][] = ["deviceId" => (string)$i, "platform" => $i === 1 ? "ios-native" : "web",
        "firebaseToken" => $value, "notificationsEnabled" => true];
}
$snapshot = (array)deliveryDevices($users->user, true, false);
$item = ["firebaseDeliveryRequested" => true, "firebaseDevices" => ["owner" => $snapshot]];
$huawei = new Client(["handler" => $stack]);
$dispatch = static fn($item) => dispatchPush($firebase, $item, ["lockedUntil" => "lease"], null, $fcm, $huawei);
$error = static fn($code) => new Response(400, [], json_encode(["error" => ["details" => [["errorCode" => $code]]]]));
$mock->append($reply(["name" => "projects/mock/messages/m"]), $error("UNREGISTERED"), $error("INVALID_ARGUMENT"),
    $error("OTHER"), new Response(503, [], "{}"));
try {
    $dispatch($item);
    throw new \RuntimeException("Temporary failure must retry");
} catch (Rejected $e) {
    if ($e->getCode() !== 503) throw $e;
}
$messages = array_map(fn($r) => json_decode((string)$r["request"]->getBody(), true)["message"], $requests);
$hashes = array_map(fn($r) => $r['$addToSet']["completedPushHashes"], $records->updates);
if (array_column($messages, "token") !== ["ok", "gone", "invalid", "other", "retry"] ||
    !isset($messages[1]["apns"]) || isset($messages[1]["webpush"]) ||
    array_column($users->removed, "firebaseToken") !== ["gone", "invalid"] ||
    $users->removed[0]["platform"] !== "ios-native" || $hashes !== array_slice($snapshot, 0, 4))
    throw new \RuntimeException("Incorrect confirmed prefix or removed device");
$users->user["devices"][5]["firebaseToken"] = "changed";
if ($dispatch($item + $records->updates[3]['$set'] + ["completedPushHashes" => $hashes]) !== [1, 3] ||
    count($requests) !== 5) throw new \RuntimeException("Retried confirmed or rotated device");
$records->held = false;
$mock->append($error("UNREGISTERED"));
try {
    $dispatch(["firebaseDevices" => ["owner" => [1 => $snapshot[1]]], "firebaseDeliveryRequested" => true]);
    throw new \RuntimeException("Missing lease error");
} catch (\RuntimeException $error) {
    if ($error->getMessage() !== "Delivery lease changed" || count($users->removed) !== 2) throw $error;
}
$records->held = true;
$users->user["devices"] = [
    ["deviceId" => "web", "firebaseToken" => "retry", "notificationsEnabled" => true],
    ["deviceId" => "next", "firebaseToken" => "later", "notificationsEnabled" => true],
    ["deviceId" => "hms", "huaweiToken" => "offline", "platform" => "huawei-native", "notificationsEnabled" => true],
    ["deviceId" => "phone", "firebaseToken" => "apple", "platform" => "ios-native", "notificationsEnabled" => true],
];
$plan = (array) deliveryDevices($users->user, true, true);
$mixed = ["firebaseDeliveryRequested" => true, "firebaseDevices" => ["owner" => $plan]];
$requests = [];
$mock->append(new Response(503, [], "{}"), $reply(["name" => "projects/mock/messages/m"]), new Response(503, [], "{}"));
foreach ([[], ["tokenSuccessCount" => 1, "completedPushHashes" => [$plan["phone"]]]] as $progress) {
    try {
        $dispatch($mixed + $progress);
        throw new \RuntimeException("Provider outage must retry");
    } catch (Rejected $e) {
        if ($e->getCode() !== 503) throw $e;
    }
}
$sent = array_map(fn($r) => json_decode((string)$r["request"]->getBody(), true)["message"]["token"], $requests);
if ($sent !== ["retry", "apple", "retry"] || end($records->updates)['$addToSet']["completedPushHashes"] !== $plan["phone"])
    throw new \RuntimeException("A provider failure skipped or replayed another provider");

putenv("HUAWEI_PUSH_CLIENT_ID=456");
putenv("HUAWEI_PUSH_CLIENT_SECRET=mock");
$mock->append($reply($auth), $reply(["code" => "80300007"]));
$onlyHuawei = ["firebaseDeliveryRequested" => true, "firebaseDevices" => ["owner" => ["hms" => $plan["hms"]]]];
if ($dispatch($onlyHuawei) !== [0, 1] || end($users->removed)["huaweiToken"] !== "offline")
    throw new \RuntimeException("Rejected Huawei destination not removed");
putenv("HUAWEI_PUSH_CLIENT_ID");
putenv("HUAWEI_PUSH_CLIENT_SECRET");

$users->user["devices"][0]["firebaseToken"] = $users->user["devices"][1]["firebaseToken"];
$mock->append($reply(["name" => "projects/mock/messages/m"]));
if ($dispatch(["recipientUserIds" => ["owner"]]) !== [1, 0] ||
    json_decode((string)end($requests)["request"]->getBody(), true)["message"]["token"] !== "later")
    throw new \RuntimeException("Legacy delivery must send only distinct browser tokens");

$mock->append($reply(["name" => "projects/mock/messages/m"]));
if ($dispatch(["deliveryStrategy" => "topic", "topicName" => " /topics/news "]) !== [1, 0] ||
    json_decode((string)end($requests)["request"]->getBody(), true)["message"]["topic"] !== "news")
    throw new \RuntimeException("Invalid topic delivery");

$db = new ChatDatabase([]);
$db->users = new class {
    public array $reads = [];
    public function find(array $query): array
    {
        $this->reads[] = $query["userId"]['$in'];
        return [];
    }
};
$queue = $db->notificationOutbox = new class {
    public array $due = [];
    public int $limit;
    public array $claims = [], $updates = [], $items = [];
    public string $fail = "";
    public function updateMany(array $query, array $update): void
    {
        if ($query["status"] !== "running" || $update['$set']["status"] !== "pending" || !isset($query["lockedUntil"]['$lte'])) {
            throw new \RuntimeException("Invalid expired lease recovery");
        }
    }
    public function find(array $query, array $options): array
    {
        $this->due = $query;
        $this->limit = $options["limit"];
        if (count($query['$and']) !== 2 || $options["sort"] !== ["createdDate" => 1]) throw new \RuntimeException("Incorrect due order");
        return [[], ["_id" => null], ["_id" => ""], ...array_map(fn($id) => ["_id" => $id], array_keys($this->items))];
    }
    public function findOneAndUpdate(array $query, array $update): ?array
    {
        if ($this->fail === "claim") throw new \RuntimeException("claim");
        $this->claims[] = $query["_id"];
        return $this->items[$query["_id"]];
    }
    public function updateOne(array $query, array $update): void
    {
        if ($this->fail === "finish") throw new \RuntimeException("finish");
        if ($query["status"] !== "running" || !$query["lockedUntil"]) throw new \RuntimeException("Missing lease");
        $this->updates[$query["_id"]] = $update;
    }
};
$window = static function(int $hour, bool $inside) use ($db, $queue): void {
    deliverNotifications($db, false, (float) mktime($hour, 0, 0, 1, 5, 2026));
    if (($queue->due["firebaseDeliveryRequested"] ?? null) !== ($inside ? null : false) || $queue->limit !== 50)
        throw new \RuntimeException("Unexpected delivery filter at hour $hour");
};
putenv("NOTIFICATIONS_OUTBOX_BATCH_SIZE=1.5");
putenv("MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_START_HOUR=-2");
putenv("MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_END_HOUR=25");
foreach ([
    [8, 18, 7, false],
    [8, 18, 8, true],
    [8, 18, 18, false],
    [22, 6, 23, true],
    [22, 6, 5, true],
    [22, 6, 6, false],
    [22, 6, 12, false],
    [8, 8, 3, true],
    [0, 24, 23, true],
    [-1, 25, 12, true],
    [24, 24, 8, false],
    [24, 24, 23, true],
] as [$start, $end, $hour, $inside]) {
    putenv("NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_START_HOUR=$start");
    putenv("NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_END_HOUR=$end");
    $window($hour, $inside);
}
putenv("MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_START_HOUR=8");
putenv("MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_END_HOUR=15");
$window(8, true);
$window(15, false);
putenv("NOTIFICATIONS_OUTBOX_BATCH_SIZE");
foreach (["START", "END"] as $bound) {
    putenv("NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_{$bound}_HOUR");
    putenv("MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_{$bound}_HOUR");
}
$saved = ["firebaseDeliveryRequested" => true, "recipientUserIds" => ["later"]];
$queue->items = [
    "lost" => null, "missing" => $saved, "empty" => $saved + ["firebaseDevices" => ["later" => []]],
    "disabled" => ["firebaseDeliveryRequested" => false],
    "selected" => $saved + ["firebaseDevices" => ["empty" => [], "owner" => ["phone" => "saved"]]],
    "old" => ["recipientUserIds" => ["legacy"], "deliveryStrategy" => "topic", "topicName" => " "],
];
$at = 1767268800.0;
if (deliverNotifications($db, false, $at) !== 5 || $queue->claims !== array_keys($queue->items)
    || $db->users->reads !== [["owner"], ["legacy"]]) throw new \RuntimeException("Incorrect audience");
foreach ($queue->updates as $update) {
    if ($update['$set']["status"] !== "sent" || $update['$set']["pendingCounterTracked"]
        || !isset($update['$unset']["completedPushHashes"])) throw new \RuntimeException("Invalid completion");
}
$redis = new class extends \Redis {
    use ChatPresence;
    public function __construct() {}
};
$redis->sockets["online:" . str_repeat("x", 36)] = true;
$db->users->reads = [];
$chat = ["notificationType" => "chat-message", "recipientUserIds" => ["online", " offline ", "offline", null, ""]];
$queue->items = [
    "fallback" => ["payload" => ["chatId" => "room"]] + $chat,
    "explicit" => ["entityId" => "other", "recipientUserIds" => ["online"]] + $chat,
    "missing" => $chat,
    "saved" => ["entityId" => "room", "firebaseDeliveryRequested" => true, "firebaseDevices" => ["online" => ["d" => "saved"]]] + $chat,
];
if (deliverNotifications($db, false, $at, $redis) !== 4
    || $db->users->reads !== [["offline"], ["online", "offline"], ["online"]]) {
    throw new \RuntimeException("Legacy presence filtering failed");
}
putenv("MYSCOUTEE_NOTIFICATIONS_INITIAL_BACKOFF_SECONDS=3");
$partial = ["tokenSuccessCount" => 1, "recipientUserIds" => ["u"], "pendingCounterTracked" => true];
$queue->items = ["first" => $partial, "last" => $partial + ["retryCount" => 4]];
deliverNotifications($db, false, $at);
$first = $queue->updates["first"]['$set'];
$last = $queue->updates["last"]['$set'];
if ($first["status"] !== "pending" || !$first["pendingCounterTracked"] || $first["retryCount"] !== 1
    || !$first["nextRetryAt"] || $last["status"] !== "failed" || $last["nextRetryAt"] !== null) {
    throw new \RuntimeException("Missing checkpoints must retry up to the limit");
}
if (abs(strtotime($first["nextRetryAt"]) - strtotime($first["updatedDate"]) - 3) > 1)
    throw new \RuntimeException("Initial backoff ignored");
putenv("MYSCOUTEE_NOTIFICATIONS_MAX_RETRIES=0");
deliverNotifications($db, false, $at);
$stopped = $queue->updates["first"]['$set'];
if ($stopped["status"] !== "failed" || $stopped["nextRetryAt"] !== null)
    throw new \RuntimeException("Retry after retries disabled");
putenv("MYSCOUTEE_NOTIFICATIONS_INITIAL_BACKOFF_SECONDS");
putenv("MYSCOUTEE_NOTIFICATIONS_MAX_RETRIES");
deliverNotifications($db, true, $at);
if ($queue->updates["first"]['$set']["status"] !== "sent") throw new \RuntimeException("Unexpected demo dispatch");
foreach (["claim", "finish"] as $stage) {
    $queue->fail = $stage;
    try {
        deliverNotifications($db, true, $at);
        throw new \RuntimeException("Suppressed storage error");
    } catch (\RuntimeException $error) {
        if ($error->getMessage() !== $stage) throw $error;
    }
}
echo "PASS mock notification snapshots, retries and leases\n";
