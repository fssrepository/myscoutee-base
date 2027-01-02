<?php
declare(strict_types=1);
namespace MyScoutee;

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
