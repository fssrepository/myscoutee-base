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
            public array $updates = [], $queries = [], $counts = [], $finds = [], $page = [], $cached = [];
            public function find(array $query, array $options = []): \ArrayObject
            {
                if ($this->failure === "page") throw new \MongoDB\Driver\Exception\RuntimeException("page");
                $this->finds[] = [$query, $options];
                return new class($options ? $this->page : $this->cached) extends \ArrayObject {
                    public function toArray(): array { return $this->getArrayCopy(); }
                };
            }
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

$page = function (string $query) use ($database) {
    $ctx = snapshotContext(["userId" => "owner"], "/notifications?" . $query, null, $database);
    inbox($ctx->server);
    return readRoom($ctx, "/notifications");
};
$encode = fn($raw) => rtrim(strtr(base64_encode($raw), "+/", "-_"), "=");
$date = "2026-03-01T10:00:00.123456789Z";
$before = count($notices->counts);
foreach (["new", "new\nbad\nn", "new\n2026-03-01T10:00:00\nn", "new\n2026-02-30T00:00:00Z\nn",
    "new\nnow\nn\nmore", "new\n$date\n ", "all\n$date\nn"] as $raw) {
    expectRoomStatus(400, fn() => $page("cursor=" . $encode($raw)));
}
foreach (["bucket=0", "limit=abc", "cursor=x", "cursor==", "cursor=bad!"] as $raw) {
    expectRoomStatus(400, fn() => $page($raw));
}
if (count($notices->counts) !== $before) throw new \RuntimeException("Invalid window reached storage");
$notices->total = 4000000000;
$last = ["_id" => "-", "createdDate" => $date];
$notices->page = [["_id" => "0", "createdDate" => $date], $last];
$first = $page("bucket=ALL&workspace=main&limit=0");
[$query, $options] = end($notices->finds);
if ($first["nextCursor"] !== $encode("all\n$date\n0") || count($first["records"]) !== 1 ||
    $first["unreadCount"] !== 2147483647 || $query != $visible + ["payload.workspaceGroupId" => null] ||
    $options["limit"] !== 2) throw new \RuntimeException("Invalid first notification page");
$notices->page = [$last];
$second = $page("bucket=all&workspace=w&limit=99&cursor=" . $encode(" All \n$date\n 0 ") . "=");
[$query, $options] = end($notices->finds);
if ($second["nextCursor"] !== null || $second["records"][0]["id"] !== "-" || $options["limit"] !== 51 ||
    $query["payload.workspaceGroupId"] !== "w" ||
    $query['$or'] !== [["createdDate" => ['$lt' => $date]], ["createdDate" => $date, "_id" => ['$lt' => "0"]]]) {
    throw new \RuntimeException("Wrong notification tie breaker");
}
$page("limit=");
[$query, $options] = end($notices->finds);
if ($options["limit"] !== 21 || $query != $visible + ["readAtIso" => null]) throw new \RuntimeException("Default page");
$notices->failure = "page";
expectRoomStatus(503, fn() => $page(""));
$notices->failure = "";
echo "PASS timestamp and id cursors keep the requested workspace\n";

$sync = function (mixed $payload) use ($database) {
    $path = "/notifications/sync";
    $body = is_string($payload) ? $payload : json_encode($payload, JSON_THROW_ON_ERROR);
    $ctx = snapshotContext(["userId" => "owner"], $path, null, $database, "POST", $body);
    inbox($ctx->server);
    return readRoom($ctx, $path, "POST");
};
$notices->finds = $notices->counts = [];
foreach (["{", "{} {}", [], 4, ["bucket" => 1], ["workspace" => false], ["limit" => "1"], ["loadedTail" => []],
    ["loadedTail" => ["id" => true]], '{"knownItems":{}}', ["knownItems" => [1]], ["knownItems" => [["id" => 1]]],
    ["knownItems" => [["revision" => "2"]]], ["knownItems" => array_fill(0, 501, ["id" => "n"])]] as $body) {
    expectRoomStatus(400, fn() => $sync($body));
}
if ($notices->counts || $notices->finds) throw new \RuntimeException("Invalid sync reached storage");
$notices->page = [];
$valid = $sync(["knownItems" => [null, ["id" => " "], ...array_fill(0, 500, ["id" => "0"])]]);
if ($valid["removedIds"] !== ["0"] || end($notices->finds)[1]["limit"] !== 500) {
    throw new \RuntimeException("Valid sync limit or numeric id lost");
}
if ($sync(null)["upserts"] !== []) throw new \RuntimeException("Unexpected empty sync result");
$row = fn($id, $revision, $group = "g") => ["_id" => $id, "revision" => $revision, "payload" => ["workspaceGroupId" => $group]];
$notices->finds = [];
$notices->cached = [$row("later", 3), $row("same", 4000000000), $row("other", 2, "h"),
    $row("read", 1) + ["readAtIso" => $date], $row("edited", 2)];
$notices->page = [$row("new", 1), $row("edited", 4)];
$known = array_map(fn($id) => ["id" => $id], [" edited ", "later", "0", "other", "read", "edited", " "]);
$known[] = ["id" => "same", "revision" => 4000000000];
$result = $sync(["workspace" => "g", "knownItems" => $known, "loadedTail" => ["id" => "0", "createdAtIso" => $date]]);
[$match, $options] = $notices->finds[1];
if ($result["removedIds"] !== ["0", "other", "read"] || array_column($result["upserts"], "id") !== ["edited", "later", "new"] ||
    array_column($result["upserts"], "revision") !== [4, 3, 1] || $options["limit"] !== 27 ||
    $notices->finds[0][0] != $visible + ["_id" => ['$in' => ["edited", "later", "0", "other", "read", "same"]]] ||
    $match['$or'] !== [["createdDate" => ['$gt' => $date]], ["createdDate" => $date, "_id" => ['$gte' => "0"]]]) {
    throw new \RuntimeException("Invalid sync order, revision or workspace filter");
}
$notices->cached = [$row("read", 2, "") + ["readAtIso" => $date], $row("moved", 2)];
$notices->page = [];
$main = $sync(["workspace" => "main", "bucket" => "all", "knownItems" => [["id" => "read"], ["id" => "moved"]]]);
if ($main["removedIds"] !== ["moved"] || $main["upserts"][0]["id"] !== "read") throw new \RuntimeException("Main workspace");
echo "PASS sync tracks revisions, removals, ties and counted ids\n";

$key = "507f1f77bcf86cd799439011";
$notices->finds = $notices->cached = [];
$notices->page = [["_id" => "legacy"]];
$reply = $sync(["knownItems" => [["id" => $key]], "loadedTail" => ["createdAtIso" => $date]]);
$id = $notices->finds[0][0]["_id"]['$in'][0];
if (!$id instanceof \MongoDB\BSON\ObjectId || (string) $id !== $key || isset($notices->finds[1][0]['$or']) ||
    $reply["removedIds"] !== [$key] || $reply["upserts"][0]["revision"] !== 1) {
    throw new \RuntimeException("Invalid notification id or partial tail");
}
echo "PASS legacy object ids and incomplete boundaries\n";
