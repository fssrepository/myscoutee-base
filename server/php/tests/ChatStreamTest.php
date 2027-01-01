<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatPresence.php";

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
final class ChatStreamRedis extends \Redis
{
    public array $commands = [];
    public bool $offline = false;
    use ChatPresence;
    public function rawCommand(string $command, mixed ...$args): mixed
    {
        $this->commands[] = [$command, ...$args];
        if ($this->offline) throw new \RedisException("stream offline");
        return "1-0";
    }
}
$ctx->server->redis = new ChatStreamRedis();
$ctx->server->redis->sockets["p:" . uuid()] = true;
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

$viewer = ["userId" => "v", "name" => "Viewer Alex", "gender" => "Female"];
$room = ["_id" => "mine", "id" => "room", "ownerUserId" => "v", "channelType" => "contact", "unread" => 2];
$db->chats = $rooms = new SnapshotRows();
$db->users = $people = new SnapshotRows();
$db->accessPolicyDefinitions = new SnapshotRows();
$db->accessPolicyDefinitions->rows = [["permission" => "message", "resourceType" => "chat", "grants" => []]];
$rooms->rows = [$room];
$people->rows = [$viewer, ["userId" => "p"]];
$ctx->server->redis->commands = [];
$stored = $db->chatMessages = new class {
    public array $msg = [], $hidden = [];
    public bool $latest = true;
    public function insertOne(array $message): void { $this->msg = $message; }
    public function findOne(array $filter, array $options = []): ?array
    {
        if (($filter["id"] ?? null) === "source") {
            if ($filter !== ["chatId" => "room", "id" => "source"] || $this->msg["replyTo"] !== ["id" => "source", "sender" => "", "text" => ""]) {
                throw new \RuntimeException("Quote must first store only the source id");
            }
            return ["sender" => "Peer", "senderAvatar" => ["id" => "p"], "text" => "full"];
        }
        return isset($filter["id"]) || $this->latest ? $this->msg : null;
    }
    public function updateOne(array $filter, array $change): self
    {
        if ($filter["_id"] !== $this->msg["_id"]) throw new \RuntimeException("Wrong message");
        $this->msg = $change['$set'] + $this->msg;
        return $this;
    }
    public function getMatchedCount(): int { return 1; }
    public function updateMany(array $filter, array $change): void { $this->hidden[] = $filter; }
};
$apply = fn($action, $data) => writeMessage($ctx, $viewer, "room", $data, $action, $stored->msg["id"] ?? "", " client ");
foreach (["bad", [null, ["type" => "image", "entityId" => "file"]]] as $invalid) {
    expectRoomStatus(400, fn() => $apply("send", ["attachments" => $invalid]));
}
if ($stored->msg) throw new \RuntimeException("Invalid attachment reached storage");
$ctx->server->redis->offline = true;
$reply = ["id" => " source ", "text" => " excerpt ", "sender" => "forged"];
$sent = $apply("send", ["replyTo" => $reply, "attachments" => [
    ["type" => " IMAGE ", "entityId" => " file ", "title" => " Photo ", "sizeBytes" => -5, "lifecycleRevision" => 9],
    ["type" => "image", "entityId" => "file", "id" => " thumb ", "previewUrl" => " link ", "status" => " unavailable "],
    ["type" => "voice"], ["title" => "missing"], null,
]]);
if ($sent["replyTo"] != ["id" => "source", "text" => "excerpt", "sender" => "Peer"] || $stored->msg["replyTo"]["senderId"] !== "p") {
    throw new \RuntimeException("Quote must use the stored sender");
}
$sentAt = new \DateTimeImmutable($stored->msg["sentAtIso"]);
if ($sentAt->format("g:i A") !== $stored->msg["time"]) throw new \RuntimeException("Wrong send time");
[$image, $thumb] = $stored->msg["attachments"];
if (count($stored->msg["attachments"]) !== 2 || !preg_match('/^[0-9a-f-]{36}$/', $image["id"])
    || $image["title"] !== "Photo" || $image["status"] !== "available" || $image["sizeBytes"] !== 0
    || array_key_exists("lifecycleRevision", $image) || $thumb["id"] !== "thumb"
    || $thumb["status"] !== "unavailable" || $thumb["previewUrl"] !== "link") {
    throw new \RuntimeException("Unexpected normalized attachments");
}
$ctx->server->redis->offline = false;
if ($sent["senderInitials"] !== "VA" || $sent["senderGender"] !== "woman" || $stored->msg["clientId"] !== "client"
    || $stored->msg["messageAttachmentKeys"] !== ["image:file"] || $stored->msg["messageReactionUserIds"] !== []
    || $rooms->batches[0][0]["updateOne"][1]['$set']["unread"] !== 0
    || $people->batches[0][0]["updateOne"][1]['$inc']["activities.chat.contacts"] !== -2) {
    throw new \RuntimeException("Wrong initial message indexes or counters");
}
$history = [["text" => "first"]];
$original = ["senderAvatar" => ["id" => "a"], "previousText" => $history, "text" => " old ", "editedAtIso" => "at"];
$change = static fn($msg, $action) => messageChange($msg, $action, ["text" => " new "], [], ["id" => "a"], "Alex", "now");
if ($change($original, "edit")["previousText"] !== [...$history, ["text" => " old ", "editedAtIso" => "at"]]
    || $original["previousText"] !== $history) {
    throw new \RuntimeException("Original edit history was altered");
}
unset($original["text"]);
if ($change($original, "edit")["previousText"][1]["text"] !== "") throw new \RuntimeException("Missing prior text");
expectRoomStatus(404, fn() => $change($original, "send"));
$first = $apply("edit", ["text" => " first "]);
$edited = $stored->msg["editedAtIso"];
$apply("edit", ["text" => "second"]);
if ($first["text"] !== "first" || $stored->msg["previousText"] !== [
    ["text" => "", "editedAtIso" => ""], ["text" => "first", "editedAtIso" => $edited],
]) throw new \RuntimeException("Previous text lost");
foreach ([true, false] as $pin) {
    $apply("pin", ["pinned" => $pin]);
    if ($stored->msg["pinnedByUserId"] !== ($pin ? "v" : "") || !!$stored->msg["pinnedAtIso"] !== $pin) {
        throw new \RuntimeException("Incorrect pin owner");
    }
}
$stored->msg["reactions"] = [["userId" => " p ", "emoji" => "p"], ["userId" => "v", "emoji" => "old"]];
$apply("reaction", ["emoji" => " yes "]);
$reaction = $stored->msg["reactions"][1];
if ($stored->msg["messageReactionUserIds"] !== ["p", "v"] || $reaction["emoji"] !== "yes"
    || $reaction["userInitials"] !== "VA" || $reaction["userGender"] !== "woman") {
    throw new \RuntimeException("Wrong stored reaction");
}
$apply("reaction", []);
unset($stored->msg["attachments"]);
$apply("attachments", ["attachments" => [["type" => "event", "entityId" => "e", "url" => " event "], ["type" => "link", "url" => "local"]]]);
if ($stored->msg["messageReactionUserIds"] !== ["p"] || $stored->msg["messageAttachmentKeys"] !== ["event:e"]) {
    throw new \RuntimeException("Stale search fields");
}
$poll = fn(...$ids) => ["type" => "poll", "id" => "vote", "title" => "Choose",
    "description" => json_encode(["options" => [["id" => "yes", "votes" => array_map(fn($uid) => ["userId" => $uid], $ids)]]])];
$stored->msg["attachments"] = [$poll("p", 1), null];
$voted = $apply("attachments", ["attachments" => [$poll("v")]]);
$votes = json_decode($voted["attachments"][0]["description"], true)["options"][0]["votes"];
if ($stored->msg["pollVoterUserIds"] !== ["p", "1", "v"] || count($voted["attachments"]) !== 1
    || $votes[1] !== ["userId" => 1] || $votes[2]["name"] !== "Viewer Alex") {
    throw new \RuntimeException("Poll vote lost an existing voter or exposed malformed attachments");
}
$stored->latest = false;
$apply("delete", []);
if (count($rooms->batches) !== 9 || count($people->batches) !== 1 || count($stored->hidden) !== 1 || count($rooms->updates) !== 1) {
    throw new \RuntimeException("Unexpected counter or preview change");
}
foreach (array_slice($rooms->batches, 1) as $batch) {
    [$filter, $update] = $batch[0]["updateOne"];
    if ($filter !== ["_id" => "mine", "archivedAtIso" => null] || $update['$inc'] !== ["revision" => 1]
        || isset($update['$set']["unread"])) throw new \RuntimeException("Changed unread while editing");
}
foreach (["messageAttachmentKeys", "pollVoterUserIds", "messageReactionUserIds", "previousText"] as $field) {
    if ($stored->msg[$field] !== []) throw new \RuntimeException("Stale $field");
}
$events = $ctx->server->redis->commands;
$payload = json_decode(end($events)[7], true);
if (count($events) !== 10 || $payload["text"] !== "" || isset($payload["messageAttachmentKeys"])) {
    throw new \RuntimeException("Unexpected stream payload");
}
echo "PASS message changes and search fields\n";

$retryRows = $db->chatMessages = new class {
    public array $inserted;
    public int $code = 11000, $finds = 0;
    public function insertOne(array $message): never
    {
        $this->inserted = $message;
        throw new \MongoDB\Driver\Exception\RuntimeException("write", $this->code);
    }
    public function findOne(array $filter): ?array
    {
        if ($filter !== ["_id" => $this->inserted["_id"], "senderAvatar.id" => "v"]) {
            throw new \RuntimeException("Retry must match stored sender and key");
        }
        return match (++$this->finds) {
            1 => ["text" => "original"] + $this->inserted,
            2 => null,
            default => throw new \MongoDB\Driver\Exception\RuntimeException("read"),
        };
    }
};
$viewer = ["userId" => "v"];
$people->rows = [$viewer];
$retry = fn($client) => writeMessage($ctx, $viewer, "room", ["text" => "retry"], "send", "", $client);
$sessions = new Rooms();
$receive = (new \ReflectionMethod($sessions, "receive"))->getClosure($sessions);
foreach ([[], ["type" => "message", "text" => " "], ["type" => "unknown"]] as $data) {
    if ($receive($ctx, $viewer, "room", $data) !== null) throw new \RuntimeException("Unexpected acknowledgement");
}
$actor = ["userId" => "viewer", "gender" => " Female "];
$socket = snapshotContext($actor);
$socket->server->redis = new ChatStreamRedis();
$socket->db->chats->rows = [["id" => "room", "ownerUserId" => "viewer", "channelType" => "contact"]];
$receive($socket, $actor, "room", ["type" => " TYPING ", "typing" => true]);
$receive($socket, $actor + ["name" => " Ada Smith "], "room", ["type" => "typing"]);
$typing = array_map(fn($command) => json_decode($command[7], true), $socket->server->redis->commands);
if ($typing[0]["senderName"] !== "viewer" || $typing[0]["senderInitials"] !== "VI" || $typing[0]["senderGender"] !== "woman"
    || !$typing[0]["typing"] || $typing[1]["senderInitials"] !== "AS" || $typing[1]["typing"]) {
    throw new \RuntimeException("Typing signal must use the current profile");
}
foreach ([[], [" ", null], "bad", [" m ", "m", "", "0"]] as $ids) {
    $receive($socket, $actor, "room", ["type" => "read", "messageIds" => $ids]);
}
if ($socket->db->chatMessages->queries !== [["chatId" => "room", "id" => ['$in' => ["m", "0"]]]]) {
    throw new \RuntimeException("Read receipts must use distinct valid message ids");
}
$socket->db->chats->rows = [];
expectRoomStatus(404, fn() => $receive($socket, $actor, "room", ["type" => "typing"]));
echo "PASS socket typing and read activity\n";
$ack = $receive($ctx, $viewer, "room", ["type" => " MESSAGE ", "text" => "retry", "clientId" => " client "]);
$original = $ack["message"];
if ($ack["type"] !== "ack" || $ack["chatId"] !== "room" || $ack["messageId"] !== $original["id"]
    || $ack["clientId"] !== "client" || $ack["error"] !== null || $ack["read"] !== null || $ack["typing"] !== null) {
    throw new \RuntimeException("Acknowledgement did not identify the stored message");
}
if ($original["text"] !== "original" || !$original["mine"] || $original["senderName"] !== "v"
    || $retryRows->inserted["clientId"] !== "client") throw new \RuntimeException("Wrong stored message");
foreach ([["client", 11000], ["client", 11000], [" ", 11000], ["client", 121]] as [$client, $code]) {
    $retryRows->code = $code;
    try {
        $retry($client);
        throw new \RuntimeException("Unexpected replay");
    } catch (Rejected $e) {
        if ($e->getCode() !== 503 || (trim($client) !== "") !== ($retryRows->inserted["id"] === $original["id"])) throw $e;
    }
}
if ($retryRows->finds !== 3 || $events !== $ctx->server->redis->commands || count($rooms->batches) !== 9 || count($people->batches) !== 1) {
    throw new \RuntimeException("Duplicate send changed room, counters or events");
}
echo "PASS stable retries return only the previous message\n";

foreach (["permission" => 503, "denied" => 403, "count" => 503, "copy" => 503, "ok" => 200] as $failure => $status) {
    $db->chats = $rooms = new SnapshotRows();
    $rooms->rows = [["memberIds" => ["v", "p"], "unread" => 0] + $room];
    $db->chatAccess = $permission = new SnapshotRows();
    $permission->failed = $failure === "permission";
    if ($failure !== "denied") $permission->rows = [["status" => "approved"]];
    $rooms->failWrite = $failure === "copy" ? 1 : 0;
    $messages = $db->chatMessages = new class($failure) {
        public array $inserted = [], $counted = [];
        public function __construct(private string $failure) {}
        public function countDocuments(array $query): int
        {
            $this->counted = $query;
            if ($this->failure === "count") throw new \MongoDB\Driver\Exception\RuntimeException("count");
            return 3;
        }
        public function insertOne(array $doc): void { $this->inserted[] = $doc; }
    };
    $ctx->server->redis->commands = $people->batches = [];
    $send = fn() => writeMessage($ctx, $viewer, "room", ["text" => "hello"]);
    if ($status !== 200) {
        expectRoomStatus($status, $send);
        if ($messages->inserted || $ctx->server->redis->commands || count($rooms->writes) !== (int) ($failure === "copy")) {
            throw new \RuntimeException("Unexpected write after $failure");
        }
        continue;
    }
    if ($send()["text"] !== "hello" || count($messages->inserted) !== 1) throw new \RuntimeException("Missing send");
    $key = chatOwnerKey("p", "room");
    $copy = $key + ["ownerUserId" => "p", "unread" => 3] + $rooms->rows[0];
    $event = json_decode($ctx->server->redis->commands[0][7], true);
    if ($permission->queries !== [["_id" => "1:pv", "status" => "approved"]]
        || $messages->counted !== ["chatId" => "room", "senderAvatar.id" => ['$ne' => "p"], "readBy.id" => ['$ne' => "p"]]
        || $rooms->writes !== [[$key, ['$setOnInsert' => $copy], ["upsert" => true]]]
        || $rooms->batches[0][1]["updateOne"][1]['$inc']["unread"] !== 1
        || $people->batches[0][0]["updateOne"][1]['$inc']["activities.chat.contacts"] !== 1
        || $event["recipientIds"] !== ["v" => true, "p" => true]) {
        throw new \RuntimeException("Missing peer copy or wrong unread counts");
    }
    $rooms->rows[] = ["unread" => 2147483647] + $copy;
    $send();
    if (count($rooms->writes) !== 1 || count($people->batches) !== 1 || $rooms->batches[1][1]["updateOne"][1]['$inc'] !== ["revision" => 1]) {
        throw new \RuntimeException("Unread limit must not credit the account again");
    }
}
echo "PASS repair peer copy after direct approval\n";
