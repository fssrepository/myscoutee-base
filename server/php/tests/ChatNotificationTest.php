<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatPresence.php";
require __DIR__ . "/support/ChatDatabase.php";
require __DIR__ . "/support/ChatRooms.php";

$db = new ChatDatabase([]);
$ctx = snapshotContext(["userId" => "me"], "/chat?sessionKind=demo", null, $db);
$ctx->server->redis = new class extends \Redis {
    use ChatPresence;
    public function __construct() {}
};
presence($ctx, "room +~*", "join", "online", uuid());
$tables = $db->users = $db->deploymentConfigurations = $db->notificationOutbox = $db->userNotifications = new class {
    public array $inserted = [];
    public bool $fail = false;
    public bool|string $active = true;
    public array $branding = ["logoUrl" => "logo"];
    public array $parent = ["userId" => "parent"];
    public string $space = "";
    public array $inbox = [];
    public ?array $old = null, $merged = null;
    public array $steps = [], $upserts = [], $counted = [];
    public string $sync;
    public function findOneAndUpdate(array $q, array $steps, array $opts): ?array
    {
        if ($q !== ["_id" => "prior", "status" => "pending"] ||
            $opts["returnDocument"] !== \MongoDB\Operation\FindOneAndUpdate::RETURN_DOCUMENT_AFTER)
            throw new \RuntimeException("Missing pending guard");
        if ($this->fail) throw new \MongoDB\Driver\Exception\RuntimeException("offline");
        $this->steps = $steps;
        return $this->merged;
    }
    public function findOne(array $q, array $opts = []): ?array
    {
        if (isset($q["collapseKey"])) {
            if ($q["status"] !== "pending" || $opts["sort"] !== ["createdDate" => 1] ||
                !isset($q["createdDate"]['$gte']) || !str_starts_with($q["collapseKey"], "chat-message:chat:"))
                throw new \RuntimeException("Wrong pending lookup");
            return $this->old;
        }
        return $this->branding ? ["branding" => $this->branding, "firebase" => ["active" => $this->active]] : null;
    }
    public function find(array $q): array
    {
        return [
            ["userId" => "me", "blockedUserIds" => ["blocked"]], ["userId" => "blocked"],
            ["userId" => "other", "blockedUserIds" => ["me"]], ["userId" => "offline", "accountUserId" => "parent", "workspaceGroupId" => $this->space],
            ["userId" => "sibling", "accountUserId" => "parent", "workspaceGroupId" => "another"],
            ["userId" => "online"], $this->parent,
        ];
    }
    public function insertOne(array $doc): void
    {
        if ($this->fail) throw new \MongoDB\Driver\Exception\RuntimeException("offline");
        $this->inserted[] = $doc;
    }
    public function getUpsertedIds(): array { return $this->upserts; }
    public function bulkWrite(array $ops): object
    {
        $this->sync = $ops[0]["updateOne"][0]["syncKey"];
        $this->inbox = $ops[0]["updateOne"][1]['$setOnInsert'];
        if (count($ops) !== ($this->old ? 2 : 1) || $ops[0]["updateOne"][1]['$setOnInsert']["recipientUserId"] !== "parent") {
            throw new \RuntimeException("Invalid notification inbox");
        }
        return $this;
    }
    public function updateMany(array $query, array $update): void
    {
        $this->counted[] = $query["userId"]['$in'];
        if ($this->old) return;
        if ($query["userId"]['$in'] !== ["parent"] || $update['$inc']["activities.notifications"] !== 1) {
            throw new \RuntimeException("Invalid notification count");
        }
    }
};
$rooms = [["ownerUserId" => "me", "memberIds" => [" offline ", "offline", "online", "other", "blocked", null, ""]]];
$frame = ["senderId" => "me", "id" => "m 1"];
foreach (["me", "online", "blocked", "other"] as $uid) notifyChat($ctx, "room +~*", [["ownerUserId" => $uid]], $frame);
notifyChat($ctx, "room +~*", $rooms, ["senderGender" => " SYSTEM "] + $frame);
if ($tables->inserted) throw new \RuntimeException("Notified hidden or connected member");
$stamp = "2026-01-01T01:00:00+01:00";
$prefix = str_repeat("x", 136);
foreach ([
    [" Ada ", str_repeat("x", 140), $stamp, "Ada: " . str_repeat("x", 140)],
    ["Ada", str_repeat("x", 141), $stamp, "Ada: " . str_repeat("x", 137) . "..."],
    ["Ada", $prefix . "😀abc", $stamp, "Ada: " . $prefix . "�..."],
    ["Ada", "", "invalid", "Ada sent a message."],
    ["", "hello", "1970-01-01T00:00:00.000999Z", "hello"],
    ["", "", "", "New chat message"],
] as [$name, $content, $ts, $expected]) {
    notifyChat($ctx, "room +~*", $rooms, $frame + ["senderName" => $name, "text" => $content, "sentAtIso" => $ts,
        "senderImageUrl" => $ts === $stamp ? " icon " : ""]);
    $row = end($tables->inserted);
    if ($row["recipientUserIds"] !== ["parent"] || $row["title"] !== ($name === "" ? "Chat" : "Ada")
        || $row["body"] !== $expected || $row["payload"]["text"] !== $content
        || ($row["payload"]["timestampMillis"] ?? null) !== ($ts === $stamp ? "1767225600000" : null)
        || $row["iconUrl"] !== ($ts === $stamp ? "icon" : "logo") || $row["clickUrl"] !== "/game?chatId=room+%2B~%2A&messageId=m+1") {
        throw new \RuntimeException("Incorrect notification preview or metadata");
    }
}
if (count($tables->inserted) !== 6) throw new \RuntimeException("Missed or duplicated notification");
$tables->space = " team +~* ";
notifyChat($ctx, "room", $rooms, $frame);
$target = "/game?chatId=room&messageId=m+1&workspaceGroupId=team+%2B~%2A";
if ($tables->inbox["actionPath"] !== $target || end($tables->inserted)["clickUrl"] !== $target
    || $tables->inbox["payload"]["workspaceGroupId"] !== "team +~*") {
    throw new \RuntimeException("Lost recipient workspace");
}
notifyChat($ctx, "room", [["ownerUserId" => "sibling", "memberIds" => ["offline"]]], $frame);
if (isset($tables->inbox["payload"]["workspaceGroupId"]) || $tables->inbox["actionPath"] !== "/game?chatId=room&messageId=m+1") {
    throw new \RuntimeException("Selected one of multiple workspaces");
}
$invite = ["_id" => "pair", "version" => 0, "status" => "pending", "requestedAtIso" => "request"];
foreach ([" team +~* " => "team+%2B~%2A", "0" => "0"] as $space => $encoded) {
    notifyAccess($ctx, [], $invite, "me", ["userId" => "offline", "accountUserId" => "parent", "workspaceGroupId" => (string) $space]);
    if ($tables->inbox["actionPath"] !== "/game?workspaceGroupId=" . $encoded || $tables->inbox["kind"] !== "contact-chat-requested") {
        throw new \RuntimeException("Missing workspace on invitation");
    }
}
notifyAccess($ctx, [], ["version" => 1, "status" => "approved", "decidedAtIso" => "decision"] + $invite, "me", ["userId" => "parent"]);
if ($tables->inbox["createdDate"] !== "decision" || $tables->inbox["actionPath"] !== "/game") {
    throw new \RuntimeException("Unexpected workspace on approval");
}
$tables->parent += ["locationCoordinates" => ["latitude" => 0, "longitude" => 0], "devices" => [
    ["notificationsEnabled" => true, "deviceId" => "0", "huaweiToken" => "one"],
    ["notificationsEnabled" => true, "deviceId" => "web", "firebaseToken" => "two"],
    ["notificationsEnabled" => true, "deviceId" => " ", "firebaseToken" => "unused"],
]];
if ((array) deliveryDevices($tables->parent, false, true) !== ["0" => hash("sha256", "hms:one")]
    || (array) deliveryDevices($tables->parent, false, false) !== []) {
    throw new \RuntimeException("Wrong device provider selected");
}
$real = snapshotContext(["userId" => "me"], "/chat", null, $db);
$real->server->redis = $ctx->server->redis;
foreach ([$rooms, [["ownerUserId" => "parent"]]] as $audience) {
    notifyChat($real, "room +~*", $audience, $frame);
    $row = end($tables->inserted);
    if (!$row["firebaseDeliveryRequested"] || (array) $row["firebaseDevices"]->parent !== ["web" => hash("sha256", "two")]) {
        throw new \RuntimeException("Invalid device snapshot for account");
    }
}
$tables->active = "false";
notifyChat($real, "room +~*", $rooms, $frame);
if (end($tables->inserted)["firebaseDeliveryRequested"]) throw new \RuntimeException("String flag enabled chat push");
$tables->branding = ["productName" => " Saved "];
notifyAccess($real, [], $invite, "me", ["userId" => "parent"]);
if ($tables->inbox["title"] !== "Saved") throw new \RuntimeException("Missing brand on invitation");
$tables->branding = [];
notifyChat($real, "room", [["ownerUserId" => "parent", "title" => " Team "]], $frame);
if ($tables->inbox["title"] !== "Team" || end($tables->inserted)["firebaseDeliveryRequested"])
    throw new \RuntimeException("Missing configuration changed chat title or enabled push");
$before = count($tables->inserted);
$tables->counted = [];
$tables->old = ["_id" => "prior", "nextRetryAt" => "later", "recipientUserIds" => ["parent"], "firebaseDeliveryRequested" => false];
$tables->merged = ["_id" => "prior", "syncKey" => "saved"];
$tables->upserts = [1 => "new"];
$retry = static function () use ($real): void {
    storeChatAlert($real, [[], ["parent" => (object) [], "second" => (object) ["phone" => "hash"]], true],
        ["parent", "second"], '$actor', "room", jobStamp(microtime(true)),
        ["type" => "chat-message", "title" => "Title", "body" => "Body", "url" => "/game", "tag" => "chat", "icon" => "", "badge" => ""]);
};
$retry();
$fields = $tables->steps[0]['$set'];
$extra = $fields["firebaseDevices"]['$mergeObjects'][0]['$literal'];
if ($fields["updatedUser"] !== ['$literal' => '$actor'] || $fields["nextRetryAt"] !== "later"
    || $fields["recipientUserIds"]['$setUnion'][1]['$literal'] !== ["parent", "second"]
    || isset($extra->parent) || $extra->second->phone !== "hash" || $tables->sync !== "saved:parent"
    || $tables->steps[1]['$set']["deliveryStrategy"]['$cond'] !== [['$gte' => [['$size' => '$recipientUserIds'], 3]], "multicast", "direct"])
    throw new \RuntimeException("Lost saved decisions");
$tables->old = ["_id" => "prior", "deliveryStrategy" => "topic"];
$tables->merged = ["_id" => "prior"];
$tables->upserts = [];
$retry();
if ($tables->sync !== "prior:parent" || $tables->counted !== [["second"]] || count($tables->steps) !== 1 ||
    isset($tables->steps[0]['$set']["firebaseDevices"]) || count($tables->inserted) !== $before)
    throw new \RuntimeException("Duplicate delivery or counter");
$tables->old = ["_id" => "prior", "firebaseDeliveryRequested" => true];
$retry();
if (!isset($tables->steps[0]['$set']["firebaseDevices"]['$mergeObjects'][0]['$literal']->parent))
    throw new \RuntimeException("Missing recipient list suppressed new devices");
$tables->merged = null;
$threshold = getenv("MYSCOUTEE_NOTIFICATIONS_MULTICAST_THRESHOLD");
try {
    putenv("MYSCOUTEE_NOTIFICATIONS_MULTICAST_THRESHOLD=2");
    $retry();
    if (end($tables->inserted)["deliveryStrategy"] !== "multicast")
        throw new \RuntimeException("Fresh delivery ignored the multicast threshold");
} finally {
    putenv("MYSCOUTEE_NOTIFICATIONS_MULTICAST_THRESHOLD" . ($threshold === false ? "" : "=" . $threshold));
}
if (count($tables->inserted) !== $before + 1 || end($tables->counted) !== ["parent", "second"])
    throw new \RuntimeException("Lost claim did not create a fresh row");
$tables->fail = true;
try {
    $retry();
    throw new \RuntimeException("Suppressed merge failure");
} catch (\MongoDB\Driver\Exception\RuntimeException) {}
$tables->old = null;
try {
    notifyChat($ctx, "room +~*", $rooms, $frame);
    throw new \RuntimeException("Suppressed storage failure");
} catch (\MongoDB\Driver\Exception\RuntimeException) {}
echo "PASS offline chat recipients, notification preview and timestamp\n";

if (iterator_to_array(pushDevices([])) || iterator_to_array(pushDevices([
    "locationCoordinates" => ["latitude" => 1, "longitude" => 2],
]))) throw new \RuntimeException("Missing locations or devices are not eligible");
$enabled = ["notificationsEnabled" => true];
$targets = [
    null, false, [], $enabled + ["huaweiToken" => "h", "firebaseToken" => "f"],
    $enabled + ["firebaseToken" => "ios:internal"], $enabled + ["huaweiToken" => str_repeat("x", 8189)],
    $enabled + ["deviceId" => " d ", "firebaseToken" => " valid ", "platform" => " ios-native "],
    $enabled + ["deviceId" => "second", "huaweiToken" => " two "],
    $enabled + ["deviceId" => "third", "firebaseToken" => "three"],
];
$selection = fn($longitude) => iterator_to_array(pushDevices([
    "locationCoordinates" => ["latitude" => 0, "longitude" => $longitude], "devices" => $targets,
]));
if ($selection(2.5) !== ["d" => "ios:valid", "second" => "hms:two", "third" => "three"]) {
    throw new \RuntimeException("Mixed or malformed push destination");
}
foreach ([null, "1", true, INF, NAN] as $invalid) {
    if ($selection($invalid) !== []) throw new \RuntimeException("Invalid delivery coordinates");
}
