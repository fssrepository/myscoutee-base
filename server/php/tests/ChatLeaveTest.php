<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

final class LeaveDatabase extends \MongoDB\Database
{
    public object $chats, $chatAccess, $users;
    public array $calls = [];
    public function __construct(private array $replies)
    {
        foreach (["chats", "chatAccess", "users"] as $name) {
            $this->$name = new class($this, $name) {
                public function __construct(private LeaveDatabase $db, private string $name) {}
                public function __call(string $method, array $args): mixed
                {
                    return $this->db->reply($this->name . "." . $method, $args);
                }
            };
        }
    }

    public function reply(string $op, array $args): mixed
    {
        if (array_pop($args)["session"] !== "mock" || !$this->replies) {
            throw new \RuntimeException("Unexpected operation $op");
        }
        $this->calls[] = [$op, ...$args];
        $reply = array_shift($this->replies);
        if ($reply instanceof \Throwable) {
            throw $reply;
        }
        return $reply;
    }

    public function leave(): array
    {
        return leaveRoom($this, ["session" => "mock"], "me", "room");
    }
}

function rejectedLeave(array $replies, int $status): void
{
    try {
        (new LeaveDatabase($replies))->leave();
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
$db = new LeaveDatabase($steps);
$result = $db->leave();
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

$archived = ["archivedAtIso" => "2026-03-09"] + $room;
$retry = new LeaveDatabase([$archived, $owner]);
$last = new LeaveDatabase([["memberIds" => ["me"]] + $room, null, null, $owner]);
if ($retry->leave()["chats"] !== 3 || array_column($retry->calls, 0) !== ["chats.findOne", "users.findOne"]
    || $last->leave()["chats"] !== 3 || count($last->calls) !== 4) {
    throw new \RuntimeException("Unexpected repeat or last-member write");
}
echo "PASS retry and last member\n";

$outgoing = ["status" => "pending", "requestedBy" => "me", "leftUserId" => "me", "rightUserId" => "peer", "version" => null] + $approved;
$db = new LeaveDatabase([$room, [$outgoing], $saved, null, ["contactRequestsPending" => 0], null, [], $owner]);
$db->leave();
if ($db->calls[2][2]['$set']["version"] !== 0 || $db->calls[3][2]['$pull'] !== ["pendingMemberIds" => "peer"]
    || $db->calls[4][1] !== ["userId" => "peer"]) {
    throw new \RuntimeException("Incorrect pending request retirement");
}
echo "PASS pending group departure without a version\n";

foreach (array_keys($steps) as $index) {
    $failure = new \MongoDB\Driver\Exception\RuntimeException("storage");
    $db = new LeaveDatabase([...array_slice($steps, 0, $index), $failure]);
    try {
        $db->leave();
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
