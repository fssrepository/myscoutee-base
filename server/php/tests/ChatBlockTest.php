<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatDatabase.php";

function setBlock(ChatDatabase $db, array $people, bool $block = true): array
{
    return personalBlock($db, ["session" => "mock"], $people, "me", "peer", $block);
}

$me = ["userId" => "me", "accountUserId" => " owner "];
$peer = ["userId" => "peer", "accountUserId" => " other "];
$people = ["me" => $me, "peer" => $peer];
$blocked = $me + ["blockedUserIds" => [" peer ", 5, "peer", "keep"]];
$matched = new class {
    public int $count = 1;
    public function getMatchedCount(): int { return $this->count; }
};
$absent = clone $matched;
$absent->count = 0;
$direct = ["_id" => "direct", "leftUserId" => "me", "rightUserId" => "peer", "status" => "approved", "version" => 3];
$group = ["_id" => "existing", "groupChatId" => "group"] + $direct;
$pending = ["_id" => "invite", "status" => "pending", "requestedBy" => "peer"] + $group;
$mine = ["_id" => "mine", "ownerUserId" => "me", "channelType" => "contact"];
$steps = [[$group, $direct, $pending], null, [$mine], null, $matched, $matched, null,
    ["contactRequestsPending" => 2], ["blockedUserIds" => ["peer"]], $matched, 4, null, $absent];
$db = new ChatDatabase($steps);
$result = setBlock($db, $people);
$calls = $db->calls;
if ($result !== [null, 2, ["peer"]] || $calls[0][1]["eventId"] !== ['$exists' => false]
    || $calls[1][1]["ownerUserId"] !== "peer" || $calls[1][2]['$pull'] !== ["memberIds" => "me"]
    || $calls[1][2]['$set'] !== ["title" => "", "avatar" => "", "lastSenderId" => ""]
    || $calls[2][1]["ownerUserId"] !== "me" || $calls[3][1]["_id"] !== "mine"
    || $calls[4][1]["_id"] !== "direct" || $calls[5][1]["_id"] !== "invite"
    || $calls[6][2] !== ['$pull' => ["pendingMemberIds" => "me"]] || $calls[7][1] !== ["userId" => "me"]
    || $calls[8][2] !== ['$addToSet' => ["blockedUserIds" => "peer"]]
    || $calls[9] !== ["userNotifications.updateMany", ["recipientUserId" => "owner", "senderUserId" => "peer"],
        ['$set' => ["hiddenByBlock" => true]]]
    || $calls[10][1] !== ["recipientUserId" => "owner", "readAtIso" => null, "hiddenByBlock" => ['$ne' => true]]
    || $calls[11] !== ["users.updateOne", ["userId" => "owner"], ['$set' => ["activities.notifications" => 4]]]
    || $calls[12][1] !== ["recipientUserId" => "other", "senderUserId" => "me"]) {
    throw new \RuntimeException("Unexpected block or notification change");
}
echo "PASS direct room, group invite and inbox counts\n";

foreach ([$peer, $peer + ["blockedUserIds" => [" me "]], null] as $other) {
    $db = new ChatDatabase([[], ["blockedUserIds" => ["keep"]], $absent, $absent]);
    $result = setBlock($db, ["me" => $blocked, "peer" => $other], false);
    $expected = isset($other["blockedUserIds"]) ? ['$set' => ["hiddenByBlock" => true]] : ['$unset' => ["hiddenByBlock" => ""]];
    if ($result !== [null, null, ["keep"]]
        || $db->calls[1][2] !== ['$pull' => ["blockedUserIds" => ['$in' => [" peer ", "peer"]]]]
        || $db->calls[2][2] !== $expected || $db->calls[3][2] !== $expected
        || $db->calls[3][1]["recipientUserId"] !== ($other ? "other" : "peer")) {
        throw new \RuntimeException("Unblock changed a reverse block");
    }
}
setBlock(new ChatDatabase([[], $absent, $absent]), ["me" => $blocked]);
setBlock(new ChatDatabase([$absent, $absent]), ["me" => ["userId" => "me"]], false);
echo "PASS reverse block and repeated changes\n";

foreach ([[], ["me" => $me], ["me" => $me, "peer" => $peer + ["workspaceGroupId" => "foreign"]], $people] as $profiles) {
    try {
        setBlock(new ChatDatabase([[], null]), $profiles);
        throw new \RuntimeException("Expected a failed block");
    } catch (Rejected $e) {
        if ($e->getCode() !== ($profiles === $people ? 503 : 404)) {
            throw $e;
        }
    }
}
foreach (array_keys($steps) as $index) {
    $failure = new \MongoDB\Driver\Exception\RuntimeException("storage");
    $db = new ChatDatabase([...array_slice($steps, 0, $index), $failure]);
    try {
        setBlock($db, $people);
        throw new \RuntimeException("Unexpected success after storage failure");
    } catch (\MongoDB\Driver\Exception\RuntimeException $error) {
        if ($error !== $failure || count($db->calls) !== $index + 1) {
            throw $error;
        }
    }
}
echo "PASS invalid peer and storage failures\n";
