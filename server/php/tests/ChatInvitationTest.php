<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatDatabase.php";

$users = ["a" => ["userId" => "a", "name" => "Alice"], "b" => ["userId" => "b", "name" => "Bob"]];
$pending = ["status" => "pending", "requestedBy" => "a", "requestedAtIso" => "2026-01-03T08:00:00Z",
    "leftUserId" => "a", "rightUserId" => "b", "version" => 1];
$approved = ["status" => "approved", "decidedAtIso" => "later", "version" => 2] + $pending;
$direct = ["memberIds" => ["a", "b"], "lastMessage" => "Third", "lastSubjectUserId" => "c", "lastSenderId" => "a", "dateIso" => "now"];
$opts = ["session" => "mock"];
$db = new ChatDatabase([null, null, null, $direct, null, null]);
applyInvitation($db, $opts, $pending, $users);
applyInvitation($db, $opts, ["message" => "First"] + $pending, $users);
applyInvitation($db, $opts, $approved, $users);
applyInvitation($db, $opts, ["status" => "rejected"] + $approved, $users);
$opening = $db->calls[1][2]['$setOnInsert'];
$insert = $db->calls[2][2];
$fields = $insert['$setOnInsert'];
$copy = $db->calls[4][2]['$setOnInsert'];
if ($db->calls[0][0] !== "chats.updateOne" || $fields["id"] !== "c-contact-YQpi.2"
    || $fields["ownerUserId"] !== "a" || $fields["memberIds"] !== ["a"] || $fields["title"] !== "Bob"
    || $insert['$addToSet'] !== ["pendingMemberIds" => "b"] || $opening["id"] !== $fields["lastMessageId"]
    || $opening["text"] !== "First" || $opening["senderAvatar"]["id"] !== "a"
    || $db->calls[1][1]["_id"] !== "chat-message:c-contact-YQpi.2:c-contact-YQpi.2-request"
    || $copy["id"] !== $fields["id"] || $copy["title"] !== "Alice" || $copy["lastMessage"] !== "Third" || $copy["lastSubjectUserId"] !== "c"
    || isset($copy["createdBy"]) || $db->calls[5][2] !== ['$pull' => ["pendingMemberIds" => "b"]]) {
    throw new \RuntimeException("Direct invitation did not preserve the request room");
}
echo "PASS opening message, approval and rejection\n";

$group = ["groupChatId" => "g"] + $approved;
$copies = [["memberIds" => ["a", "c"]], ["memberIds" => [" d ", "", "c"]], []];
$ids = ["a", "b", "c", "d"];
foreach ([true, false] as $existing) {
    $saved = new class($existing) {
        public function __construct(private bool $existing) {}
        public function getMatchedCount(): int { return (int) $this->existing; }
    };
    $room = $direct + ["contactGroup" => $existing, "createdBy" => "c"];
    if ($existing) {
        $room += ["groupCreatedBy" => "c", "groupCreatedAtIso" => "start", "pendingMemberIds" => ["e"]];
    }
    $db = new ChatDatabase([$room, $copies, $users, ...($existing ? [$saved, null] : [null, $saved]), null, null]);
    applyInvitation($db, $opts, $group, $users);
    $calls = $db->calls;
    $fields = $calls[$existing ? 3 : 4][2]['$setOnInsert'];
    if ($calls[1] !== ["chats.find", ["id" => "g", "archivedAtIso" => null]]
        || $calls[2][1]["userId"]['$in'] !== $ids || $fields["memberIds"] !== $ids
        || $fields["pendingMemberIds"] !== ($existing ? ["e"] : []) || $fields["createdBy"] !== "c"
        || $fields["groupCreatedBy"] !== ($existing ? "c" : "a") || $fields["invitedAtIso"] !== $pending["requestedAtIso"]
        || $calls[5][1]["memberIds"] !== ['$not' => ['$all' => $ids]] || $calls[5][2]['$addToSet'] !== ["memberIds" => ['$each' => $ids]]
        || $calls[6][2] !== ['$pull' => ["pendingMemberIds" => "b"]]) {
        throw new \RuntimeException("Incorrect membership merge");
    }
    if ($existing && ($calls[4][1]["archivedAtIso"] !== ['$ne' => null] || isset($calls[4][2]['$set']["unread"])
        || !isset($calls[4][2]['$unset']["archivedAtIso"]))) {
        throw new \RuntimeException("Unexpected change to active copy");
    }
    if (!$existing && $calls[3][1]["contactGroup"] !== ['$ne' => true]) {
        throw new \RuntimeException("Overwriting existing group history");
    }
}
echo "PASS active roster merge and archived copies\n";

$blocked = [["userId" => "c", "blockedUserIds" => ["b"]]];
foreach ([[$group, [null]], [$group, [$direct, $copies, $blocked]],
          [$approved, [["memberIds" => ["a", "b", "c"]] + $direct, $blocked]]] as [$row, $replies]) {
    try {
        applyInvitation(new ChatDatabase($replies), $opts, $row, $users);
        throw new \RuntimeException("Expected conflict");
    } catch (Rejected $error) {
        if ($error->getCode() !== 409) {
            throw $error;
        }
    }
}
echo "PASS unavailable room and blocked members\n";
