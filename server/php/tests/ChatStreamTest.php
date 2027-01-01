<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

$rooms = new Rooms();
$encode = (new \ReflectionMethod($rooms, "encodeFrame"))->getClosure($rooms);
$cache = [];
$hidden = ["senderHidden" => true, "text" => "masked", "mine" => false];
$shared = ["senderId" => "s", "senderName" => "Alex", "text" => "shared"];
$event = ["type" => "message", "chatId" => "room", "viewerMessages" => ["a" => $hidden],
    "recipientIds" => ["a" => true, "b" => true, "s" => true, "c" => false]] + $shared;
foreach (["b", "a", "s", "a", "b"] as $id) {
    $message = json_decode($encode($event, $id, $cache), true)["message"];
    if ($message !== ($id === "a" ? $hidden : $shared + ["mine" => $id === "s"])) {
        throw new \RuntimeException("Private frame exposed or cached for another recipient");
    }
}
if ($encode($event, "c", $cache) !== null || $encode($event, "other", $cache) !== null) {
    throw new \RuntimeException("Unexpected recipient");
}
$cache = [];
$receipt = ["type" => "read", "chatId" => "room", "senderInitials" => "S", "senderGender" => "man",
    "senderImageUrl" => "img", "messageIds" => ["m"], "readAtIso" => "now", "unread" => 1,
    "recipientIds" => ["b" => true]] + $shared;
if ($encode($receipt, "a", $cache) !== null || json_decode($encode($receipt, "b", $cache), true)["read"]["messageIds"] !== ["m"]) {
    throw new \RuntimeException("Receipt scope");
}
$cache = [];
$typing = ["type" => "typing", "typing" => true] + $receipt;
unset($typing["recipientIds"]);
if (!json_decode($encode($typing, "b", $cache), true)["typing"]["typing"]) {
    throw new \RuntimeException("Typing frame missing");
}

require __DIR__ . "/support/ChatDatabase.php";
require __DIR__ . "/support/ChatRooms.php";
$db = new ChatDatabase([]);
$db->users = $users = new SnapshotRows();
$users->rows = [
    ["userId" => "s", "blockedUserIds" => ["c", "outside"]], ["userId" => "a", "blockedUserIds" => ["s"]],
    ["userId" => "b"], ["userId" => "c"], ["userId" => "other", "blockedUserIds" => ["b"]],
];
$copies = array_map(fn($id) => ["ownerUserId" => $id, "channelType" => "contact", "memberIds" => ["other"]], ["a", "b", "c"]);
$message = ["chatId" => "room", "id" => "m", "sender" => "Alex", "senderAvatar" => ["id" => "s"],
    "text" => "shared", "clientId" => "private"];
[$view, $published] = messageDelivery($db, $message, $users->rows[1], $copies);
$event = json_decode(json_encode($published, JSON_THROW_ON_ERROR), true);
$cache = [];
if (count($users->queries) !== 1 || count($users->queries[0]["userId"]['$in']) !== 5
    || $event["recipientIds"] !== ["a" => true, "b" => true, "c" => true] || isset($event["mine"])
    || array_keys($event["viewerMessages"]) !== ["a", "c"] || !$view["senderHidden"] || $view["clientId"] !== ""
    || json_decode($encode($event, "a", $cache), true)["message"] !== $view
    || json_decode($encode($event, "c", $cache), true)["message"] !== $view
    || json_decode($encode($event, "b", $cache), true)["message"]["senderName"] !== "Alex"
    || $encode($event, "other", $cache) !== null) {
    throw new \RuntimeException("Delivery must isolate both block directions and limit contact recipients");
}
[, $ordinary] = messageDelivery($db, $message, $users->rows[2], []);
if (isset($ordinary["viewerMessages"]) || isset($ordinary["recipientIds"])) {
    throw new \RuntimeException("Unexpected delivery restrictions");
}

$rooms = array_map(fn($id) => ["ownerUserId" => $id, "channelType" => "contact"], ["s", "a", "b", "c"]);
$users->queries = [];
$users->rows = [["userId" => "s", "blockedUserIds" => ["a"]], ["userId" => "b", "blockedUserIds" => ["s"]]];
if (activityRecipients($db, [], "s") !== []
    || activityRecipients($db, array_slice($rooms, 0, 2), "s") !== ["s" => true, "a" => true] || $users->queries
    || activityRecipients($db, $rooms, "s") !== ["s" => true, "c" => true]
    || $users->queries[0]['$or'][1] !== ["userId" => ['$in' => ["s", "a", "b", "c"]], "blockedUserIds" => "s"]) {
    throw new \RuntimeException("Activity must exclude both block directions");
}
$rooms[0]["contactGroup"] = true;
if (activityRecipients($db, array_slice($rooms, 0, 2), "s") !== ["s" => true]) {
    throw new \RuntimeException("Two-person groups require a fresh block check");
}
$rooms[0]["channelType"] = "event";
$users->failed = true;
if (activityRecipients($db, $rooms, "s") !== []) throw new \RuntimeException("Activity must fail closed");

$ctx = snapshotContext(["userId" => "s"], "/chat?sessionKind=demo", null, $db);
$ctx->server->redis = new class extends \Redis {
    public array $commands = [];
    public function rawCommand(string $command, mixed ...$args): mixed
    {
        $this->commands[] = [$command, ...$args];
        return "1-0";
    }
};
$activity = ["type" => "typing", "chatId" => "room", "senderId" => "s"];
publish($ctx, $activity, $rooms);
$users->failed = false;
publish($ctx, $activity, $rooms);
publish($ctx, ["type" => "message"]);
$commands = $ctx->server->redis->commands;
if (count($commands) !== 2 || $commands[0][0] !== "XADD" || $commands[0][1] !== STREAM
    || $commands[0][9] !== "true" || json_decode($commands[0][7], true) !== $activity + ["recipientIds" => ["s" => true, "c" => true]]) {
    throw new \RuntimeException("Publish must scope the event before writing to Redis");
}

$reader = ["userId" => "v", "accountUserId" => "parent", "name" => "Viewer Alex", "gender" => "Female", "images" => [" photo "]];
$chat = ["id" => "room", "ownerUserId" => "v", "channelType" => "contact", "unread" => 10];
$tables = $db->chatMessages = $db->userNotifications = $db->users = $db->chats = new class {
    public array $updates = [], $notifications = [], $counters = [], $matches = [];
    public int $changed = 1, $seen = 0, $modified = 0;
    public ?array $before = ["unread" => 3, "channelType" => "supportCase"];
    public function updateOne(array $q, array $update): self
    {
        if (isset($q["userId"])) {
            $this->counters[] = [$q["userId"], $update['$inc']];
        } else {
            $this->updates[] = $q;
            $this->modified = (int) ($q["id"] !== "race");
        }
        return $this;
    }
    public function updateMany(array $q, array $update): self
    {
        if (isset($q["recipientUserId"])) {
            $this->notifications[] = $q;
            $this->modified = $this->changed;
        } else {
            $this->updates[] = $q;
            $this->modified = $this->seen;
        }
        return $this;
    }
    public function getModifiedCount(): int { return $this->modified; }
    public function findOneAndUpdate(array $q, array $pipeline): ?array
    {
        $this->matches[] = $pipeline[0]['$set']["unread"];
        return $this->before;
    }
};
$ctx->server->redis->commands = [];
$rows = [
    [], ["id" => "own", "senderAvatar" => ["id" => " v "]], ["id" => "gone", "deletedAtIso" => "now"],
    ["id" => "seen", "readBy" => [["id" => " v "]]], ["id" => "indexed", "messageReadByUserIds" => ["v"]],
    ["id" => "race"], ["id" => "first"], ["id" => "second"],
];
$receipt = mark($ctx, $reader, $chat, $rows, false);
if ($receipt["messageIds"] !== ["first", "second"] || $receipt["unread"] !== 1 || $receipt["userImageUrl"] !== "photo"
    || $rows[6]["readBy"] !== [["id" => "v", "initials" => "VA", "gender" => "woman"]]
    || $rows[7]["messageReadByUserIds"] !== ["v"] || isset($rows[5]["readBy"])
    || array_column($tables->updates, "id") !== ["race", "first", "second"]
    || $tables->notifications[0]["recipientUserId"] !== "parent"
    || $tables->notifications[0]["payload.messageId"]['$in'] !== $receipt["messageIds"]
    || $tables->counters[0] !== ["parent", ["activities.notifications" => -1]]
    || $tables->counters[1][1]["activities.chat.appSupport"] !== -2
    || $tables->matches[0]['$max'][1]['$subtract'] !== ['$unread', 2]
    || json_decode($ctx->server->redis->commands[0][7], true)["messageIds"] !== $receipt["messageIds"]
    || mark($ctx, $reader, $chat, $rows, false, "race") !== null || count($tables->notifications) !== 1) {
    throw new \RuntimeException("Read receipts must include only successfully updated messages");
}
$tables->changed = 0;
$tables->before = null;
$empty = [];
$one = [["id" => "m"]];
$zero = ["unread" => 0] + $chat;
if (mark($ctx, $reader, $zero, $empty, true) !== null || mark($ctx, $reader, $zero, $one, true) !== null
    || mark($ctx, $reader, $chat, $empty, true)["unread"] !== 0 || count($ctx->server->redis->commands) !== 1) {
    throw new \RuntimeException("Empty receipts must not publish");
}
$tables->before = $chat;
$tables->seen = 2;
if (mark($ctx, $reader, $chat, $one, true)["unread"] !== 0
    || isset(end($tables->updates)["id"]) || isset(end($tables->notifications)["payload.messageId"])
    || end($tables->counters)[1]["activities.chat.contacts"] !== -10 || end($tables->matches) !== 0) {
    throw new \RuntimeException("Opening the first page must clear all persisted unread messages");
}
mark($ctx, ["userId" => "v"], ["ownerUserId" => "other"] + $chat, $one, false);
if (count($tables->matches) !== 3) throw new \RuntimeException("Foreign counter modified");
