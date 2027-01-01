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
