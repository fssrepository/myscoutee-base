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
