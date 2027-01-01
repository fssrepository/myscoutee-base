<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

require __DIR__ . "/support/ChatDatabase.php";

function leaveFrom(ChatDatabase $db): array
{
    return leaveRoom($db, ["session" => "mock"], "me", "room");
}

function rejectedLeave(array $replies, int $status): void
{
    try {
        leaveFrom(new ChatDatabase($replies));
    } catch (Rejected $e) {
        if ($e->getCode() === $status) {
            return;
        }
        throw $e;
    }
    throw new \RuntimeException("Expected $status from leave");
}

$room = ["_id" => "mine", "id" => "room", "ownerUserId" => "me", "memberIds" => ["me", "peer"], "channelType" => "contact"];
$owner = ["activities" => ["chats" => 3, "chat" => ["contacts" => 2]]];
$approved = ["_id" => "current", "groupChatId" => "room", "status" => "approved", "version" => 1];
$rows = [
    ["_id" => "direct", "groupChatId" => "", "leftUserId" => "me", "rightUserId" => "peer", "status" => "approved"],
    ["_id" => "incoming", "status" => "pending", "requestedBy" => "other"] + $approved,
    $approved,
];
$saved = new class {
    public int $matched = 1;
    public function getMatchedCount(): int { return $this->matched; }
};
$group = ["contactGroup" => true, "pendingMemberIds" => ["other"]] + $room;
$steps = [$group, $rows, $saved, null, ["unread" => 2], null, $owner];
$db = new ChatDatabase($steps);
$result = leaveFrom($db);
$calls = $db->calls;
if ($result["chats"] !== 3 || $result["chatCounters"]["contacts"] !== 2
    || $calls[0] !== ["chats.findOne", ["id" => "room", "ownerUserId" => "me", "channelType" => "contact"]]
    || $calls[1][1]["_id"]['$in'] !== ["2:mepeer", "room:2:mepeer", "2:meother", "room:2:meother"]
    || $calls[2][1] !== ["_id" => "current", "version" => 1, "status" => "approved"]
    || $calls[2][2]['$set']["status"] !== "archived" || $calls[2][2]['$set']["version"] !== 2
    || $calls[3][2]['$pull'] !== ["memberIds" => "me"] || $calls[3][1]["ownerUserId"] !== ['$ne' => "me"]
    || $calls[4][2]['$set'] !== ["unread" => 0, "archivedAtIso" => $calls[2][2]['$set']["decidedAtIso"]]
    || $calls[5][2]['$inc'] !== ["activities.chats" => -2, "activities.chat.all" => -2, "activities.chat.contacts" => -2]
    || $calls[6] !== ["users.findOne", ["userId" => "me"]]) {
    throw new \RuntimeException("Incorrect group departure");
}
echo "PASS group departure and unread counters\n";

$legacy = ["lastMessage" => "Sent an image", "memberIds" => ["me"]] + $room;
$item = ["id" => "m", "sentAtIso" => "then", "attachments" => [["type" => "image"]]];
foreach ([[$item, "m"], [null, null], [["text" => "other"] + $item, null]] as [$latest, $expected]) {
    $db = new ChatDatabase([$legacy, null, $latest, null, $owner]);
    leaveFrom($db);
    $fields = $db->calls[3][2]['$set'];
    if (($fields["lastMessageId"] ?? null) !== $expected || $db->calls[2] !== [
        "chatMessages.findOne", ["chatId" => "room", "sentAtIso" => ['$lte' => $fields["archivedAtIso"]]],
    ]) {
        throw new \RuntimeException("Wrong legacy preview at departure");
    }
}
$known = new ChatDatabase([["lastMessageId" => "known"] + $legacy, null, null, $owner]);
leaveFrom($known);
if ($known->calls[2][0] !== "chats.findOneAndUpdate") throw new \RuntimeException("Unexpected preview lookup");
$failure = new \MongoDB\Driver\Exception\RuntimeException("preview");
$db = new ChatDatabase([$legacy, null, $failure]);
try {
    leaveFrom($db);
    throw new \RuntimeException("Preview lookup failure should abort the transaction");
} catch (\MongoDB\Driver\Exception\RuntimeException $error) {
    if ($error !== $failure || count($db->calls) !== 3) throw $error;
}
echo "PASS archive only links matching previews at departure\n";

$archived = ["archivedAtIso" => "2026-03-09"] + $room;
$retry = new ChatDatabase([$archived, $owner]);
$last = new ChatDatabase([["memberIds" => ["me"]] + $room, null, null, $owner]);
if (leaveFrom($retry)["chats"] !== 3 || array_column($retry->calls, 0) !== ["chats.findOne", "users.findOne"]
    || leaveFrom($last)["chats"] !== 3 || count($last->calls) !== 4) {
    throw new \RuntimeException("Unexpected repeat or last-member write");
}
echo "PASS retry and last member\n";

$outgoing = ["status" => "pending", "requestedBy" => "me", "leftUserId" => "me", "rightUserId" => "peer", "version" => null] + $approved;
$db = new ChatDatabase([$room, [$outgoing], $saved, null, ["contactRequestsPending" => 0], null, [], $owner]);
leaveFrom($db);
if ($db->calls[2][2]['$set']["version"] !== 0 || $db->calls[3][2]['$pull'] !== ["pendingMemberIds" => "peer"]
    || $db->calls[4][1] !== ["userId" => "peer"]) {
    throw new \RuntimeException("Incorrect pending request retirement");
}
echo "PASS pending group departure without a version\n";

foreach (array_keys($steps) as $index) {
    $failure = new \MongoDB\Driver\Exception\RuntimeException("storage");
    $db = new ChatDatabase([...array_slice($steps, 0, $index), $failure]);
    try {
        leaveFrom($db);
        throw new \RuntimeException("Unexpected success after storage failure");
    } catch (\MongoDB\Driver\Exception\RuntimeException $error) {
        if ($error !== $failure || count($db->calls) !== $index + 1) {
            throw $error;
        }
    }
}
rejectedLeave([null], 404);
rejectedLeave([["memberIds" => ["other"]]], 404);
rejectedLeave([$archived, null], 503);
rejectedLeave([$room, [["version" => PHP_INT_MAX] + $approved]], 409);
$saved->matched = 0;
rejectedLeave([$room, [$approved], $saved], 409);
echo "PASS conflicts and failures before counters\n";
