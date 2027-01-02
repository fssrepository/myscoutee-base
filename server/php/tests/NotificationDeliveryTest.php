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
$partial = ["tokenSuccessCount" => 1, "recipientUserIds" => ["u"], "pendingCounterTracked" => true];
$queue->items = ["first" => $partial, "last" => $partial + ["retryCount" => 4]];
deliverNotifications($db, false, $at);
$first = $queue->updates["first"]['$set'];
$last = $queue->updates["last"]['$set'];
if ($first["status"] !== "pending" || !$first["pendingCounterTracked"] || $first["retryCount"] !== 1
    || !$first["nextRetryAt"] || $last["status"] !== "failed" || $last["nextRetryAt"] !== null) {
    throw new \RuntimeException("Missing checkpoints must retry up to the limit");
}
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
