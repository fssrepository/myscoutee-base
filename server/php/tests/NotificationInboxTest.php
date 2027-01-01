<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatRooms.php";

$db = snapshotContext([])->db;
$preferences = function (string $body, string $owner = "owner") use ($db) {
    $path = "/notifications/preferences";
    $ctx = snapshotContext(["userId" => $owner], $path . "?userId=other", null, $db, "PUT", $body);
    inbox($ctx->server);
    return readRoom($ctx, $path, "PUT");
};
foreach (['{', '{}', '{"muted":true} {}', '{"muted":"false"}', '{"muted":1}', '{"muted":null}'] as $body) {
    expectRoomStatus(400, fn() => $preferences($body));
}
expectRoomStatus(401, fn() => $preferences('{"muted":true}', ' '));
foreach ([true, false] as $muted) {
    if ($preferences(json_encode(["muted" => $muted, "userId" => "other"])) !== ["muted" => $muted] ||
        end($db->users->writes) !== [["userId" => "owner"], ['$set' => ["notificationPreferences.muted" => $muted]], []]) {
        throw new \RuntimeException("Wrong notification preference or owner");
    }
}
$db->users->failWrite = 3;
expectRoomStatus(503, fn() => $preferences('{"muted":true}'));
echo "PASS preferences require an authenticated owner and a boolean\n";

$database = new class extends \MongoDB\Database {
    public SnapshotRows $users;
    public object $userNotifications;
    public function __construct()
    {
        $this->users = new SnapshotRows();
        $this->userNotifications = new class {
            public array $updates = [], $queries = [], $counts = [];
            public ?array $changed = null, $row = null;
            public int $total = 0;
            public string $failure = "";
            public function findOneAndUpdate(array $q, array $update, array $options): ?array
            {
                if ($this->failure === "update") throw new \MongoDB\Driver\Exception\RuntimeException("update");
                $this->updates[] = [$q, $update, $options];
                return $this->changed;
            }
            public function findOne(array $q): ?array
            {
                if ($this->failure === "find") throw new \MongoDB\Driver\Exception\RuntimeException("find");
                $this->queries[] = $q;
                return $this->row;
            }
            public function countDocuments(array $q, array $options = []): int
            {
                if ($this->failure === "count") throw new \MongoDB\Driver\Exception\RuntimeException("count");
                $this->counts[] = $q;
                return $this->total;
            }
        };
    }
};
$read = function (string $id = " n ") use ($database) {
    $path = "/notifications/$id/read";
    $ctx = snapshotContext(["userId" => "owner"], "/notifications/" . rawurlencode($id) . "/read", null, $database, "POST");
    inbox($ctx->server);
    return readRoom($ctx, $path, "POST");
};
$notices = $database->userNotifications;
$notices->changed = $notices->row = ["_id" => "n", "senderUserId" => "0", "readAtIso" => " now ", "revision" => 4000000000,
    "payload" => ["senderName" => " old ", "senderAvatarUrl" => " /old "]];
$database->users->rows = [["userId" => "0", "name" => " Ada ", "images" => [null, " ", " /photo "]]];
$notices->total = 4000000000;
$visible = ["hiddenByBlock" => ['$ne' => true], "recipientUserId" => "owner"];
foreach ([["Ada", "/photo", 2147483647], ["old", "/old", 4]] as [$name, $image, $count]) {
    $reply = $read();
    $item = $reply["notification"];
    [$filter, $pipeline, $options] = end($notices->updates);
    $fields = $pipeline[0]['$set'];
    if ($filter != $visible + ["_id" => "n", "readAtIso" => null] ||
        $options["returnDocument"] !== \MongoDB\Operation\FindOneAndUpdate::RETURN_DOCUMENT_AFTER ||
        $fields["updatedUser"] !== ['$literal' => "owner"] || $fields["readAtIso"] !== $fields["updatedDate"] ||
        $fields["revision"] !== ['$add' => [['$ifNull' => ['$revision', 1]], 1]] ||
        end($notices->counts) != $visible + ["readAtIso" => null] || $reply["unreadCount"] !== $count ||
        $item["senderUserId"] !== "0" || $item["senderName"] !== $name || $item["senderAvatarUrl"] !== $image ||
        $item["readAtIso"] !== "now" || $item["revision"] !== 4000000000 || $item["occurrenceCount"] !== 1) {
        throw new \RuntimeException("Invalid notification read");
    }
    $notices->changed = null;
    $database->users->rows = [];
    $notices->total = 4;
}
if ($notices->queries !== [$visible + ["_id" => "n"]] ||
    $database->users->writes !== [[["userId" => "owner"], ['$inc' => ["activities.notifications" => -1]], []]]) {
    throw new \RuntimeException("A repeated read changed the counter");
}
expectRoomStatus(400, fn() => $read(" "));
foreach (["update", "find", "count"] as $stage) {
    $notices->failure = $stage;
    expectRoomStatus(503, $read);
}
$notices->failure = "";
$notices->row = null;
expectRoomStatus(404, $read);
$notices->row = ["_id" => "n"];
$system = $read()["notification"];
if ($system["senderName"] !== null || $system["senderUserId"] !== null ||
    $system["senderAvatarUrl"] !== null || $system["revision"] !== 1 || $system["readAtIso"] !== null) {
    throw new \RuntimeException("Senderless notification leaked sender details");
}
$notices->changed = $notices->row;
$database->users->failWrite = 2;
expectRoomStatus(503, $read);
echo "PASS read receipts are scoped, idempotent and preserve 64-bit revisions\n";
