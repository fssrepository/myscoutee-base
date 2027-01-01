<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatDatabase.php";

function chatContext(array $replies, array $command = [], array $owner = ["userId" => "b"]): Context
{
    $app = new Server();
    $app->real = $app->demo = new ChatDatabase($replies);
    $app->demo->snapshot = [];
    $connection = new class extends \Workerman\Connection\TcpConnection {
        public function __construct() {}
        public function __destruct() {}
    };
    $body = json_encode($command, JSON_THROW_ON_ERROR);
    $request = new \Workerman\Protocols\Http\Request(
        "PUT /navigator/chat-access/a HTTP/1.1\r\nHost: local\r\nX-App-Session-Kind: demo\r\nContent-Length: " .
        strlen($body) . "\r\n\r\n" . $body
    );
    $ctx = new Context($app, $request, $connection);
    $ctx->delegated = $owner;
    return $ctx;
}

function rejectedTransaction(int $status, Context $ctx, bool $leave = false): void
{
    try {
        $leave ? leaveChat($ctx, "room") : accessSnapshot($ctx, "a");
        throw new \RuntimeException("Expected $status from transaction");
    } catch (Rejected $error) {
        if ($error->getCode() !== $status) {
            throw $error;
        }
    }
}

$people = [["userId" => "a", "name" => "Alice"], ["userId" => "b", "name" => "Bob"]];
$pending = ["status" => "pending", "requestedBy" => "a", "version" => 1, "requestedAtIso" => "2026-01-03T08:00:00Z"];
$request = ["action" => "request"];
$reject = ["action" => "reject", "version" => 1, "groupChatId" => "g"];
$matched = new class {
    public function getMatchedCount(): int { return 1; }
};
$absent = new class {
    public function getMatchedCount(): int { return 0; }
};
$notices = [null, null, null, null];
$counter = ["contactRequestsPending" => 3];
foreach ([true, false] as $new) {
    $ctx = chatContext([$people, $new ? null : $pending + ["groupChatId" => "g"], $matched, null, ...$notices, $counter],
        $new ? $request : $reject);
    $result = accessSnapshot($ctx, " a ");
    $calls = $ctx->db->calls;
    $saved = $calls[2][$new ? 1 : 2];
    $event = $calls[5][1];
    if ($calls[2][0] !== ($new ? "chatAccess.insertOne" : "chatAccess.replaceOne")
        || $saved["version"] !== ($new ? 0 : 2) || $saved["_id"] !== ($new ? "1:ab" : "g:1:ab")
        || $calls[5][0] !== "notificationOutbox.insertOne" || $event["recipientUserIds"] !== ["a"]
        || $event["notificationType"] !== ($new ? "contact-chat-requested" : "contact-chat-rejected")
        || $calls[6][0] !== "userNotifications.bulkWrite" || $calls[8][1] !== ["userId" => $new ? "a" : "b"]
        || $result["pendingCount"] !== ($new ? 0 : 3)) {
        throw new \RuntimeException("Unexpected access change, notification or pending count");
    }
}
$ctx = chatContext([$people, $pending], $request);
accessSnapshot($ctx, "a");
if (count($ctx->db->calls) !== 2) {
    throw new \RuntimeException("Repeated request wrote a second invitation");
}
$ctx = chatContext([$people, [], ["blockedUserIds" => ["a"]], $absent, $absent], ["action" => "block"]);
if (accessSnapshot($ctx, "a")["blockedCount"] !== 1) {
    throw new \RuntimeException("Snapshot ignored the block");
}
echo "PASS transactional request, rejection, retry and block\n";

foreach ([[], [$people[0]], [$people[1]]] as $profiles) {
    rejectedTransaction(404, chatContext([$profiles], $request));
}
foreach ([["status" => "archived"], ["status" => "rejected", "version" => PHP_INT_MAX]] as $current) {
    rejectedTransaction(409, chatContext([$people, $current], $request));
}
$group = $pending + ["groupChatId" => "g"];
rejectedTransaction(409, chatContext([$people, $group, $absent], $reject));
rejectedTransaction(503, chatContext([$people, $group, $matched, null, ...$notices, null], $reject));
foreach ([11000 => 409, 121 => 503] as $code => $status) {
    rejectedTransaction($status, chatContext([$people, null, new \MongoDB\Driver\Exception\RuntimeException("write", $code)], $request));
}
$ctx = chatContext([], $request);
$ctx->db->failSession = true;
rejectedTransaction(503, $ctx);
rejectedTransaction(503, $ctx, true);
echo "PASS missing profiles, conflicting saves, failed counter and unavailable sessions\n";

foreach (["", "anonymousUser"] as $id) {
    rejectedTransaction(401, chatContext([], [], ["userId" => $id]), true);
}
rejectedTransaction(503, chatContext([new \MongoDB\Driver\Exception\RuntimeException("read")]), true);
foreach ([["userId" => "b"], ["userId" => "child", "accountUserId" => "b"]] as $owner) {
    $ctx = chatContext([["memberIds" => ["b"], "archivedAtIso" => "earlier"], ["activities" => ["chats" => 3]]], [], $owner);
    if (leaveChat($ctx, "room")["chats"] !== 3 || $ctx->db->calls[0][1]["ownerUserId"] !== "b") {
        throw new \RuntimeException("Incorrect account counters on leave");
    }
}
echo "PASS authenticated departure and stored account counters\n";

rejectedTransaction(503, chatContext([new \MongoDB\Exception\InvalidArgumentException("read")]), true);
rejectedTransaction(400, chatContext([$people, null]));
$ctx = chatContext([$people, $pending, $matched, ["memberIds" => ["a", "b", "c"]], [], $absent,
    ...$notices, $counter], ["action" => "approve", "version" => 1]);
if (accessSnapshot($ctx, "a")["pendingCount"] !== 3
    || $ctx->db->calls[5][2]['$setOnInsert']["contactGroup"]
    || $ctx->db->calls[5][2]['$setOnInsert']["dateIso"] !== "") {
    throw new \RuntimeException("Direct approval incorrectly converted the room");
}
$people[1]["blockedUserIds"] = ["c"];
rejectedTransaction(409, chatContext([$people, $group, $matched, ["memberIds" => ["a", "b"]], [["memberIds" => ["c"]]],
    [["userId" => "c"]]], ["action" => "approve"] + $reject));
echo "PASS direct and group approvals recheck current members\n";
