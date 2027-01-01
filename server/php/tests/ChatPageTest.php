<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatDatabase.php";
require __DIR__ . "/support/ChatRooms.php";

final class PageCursor extends \ArrayIterator implements \MongoDB\Driver\CursorInterface
{
    public function current(): array { return parent::current(); }
    public function key(): ?int { return parent::key(); }
    public function getId(): \MongoDB\BSON\Int64 { throw new \LogicException(); }
    public function getServer(): \MongoDB\Driver\Server { throw new \LogicException(); }
    public function isDead(): bool { return !$this->valid(); }
    public function setTypeMap(array $typemap): void { throw new \LogicException(); }
    public function toArray(): array { return $this->getArrayCopy(); }
}

final class PageRows extends \MongoDB\Collection
{
    public array $filter, $options;
    public ?int $total = null;
    public bool $failed = false;
    public array $countFilter = ["ownerUserId" => "me", "archivedAtIso" => null];
    public function __construct(public array $items) {}
    public function find(array|object $filter = [], array $options = []): PageCursor
    {
        if ($this->failed) {
            throw new \MongoDB\Driver\Exception\RuntimeException("offline");
        }
        $this->filter = $filter;
        $this->options = $options;
        return new PageCursor($this->items);
    }
    public function countDocuments(array|object $filter = [], array $options = []): int
    {
        if ($filter !== $this->countFilter) {
            throw new \RuntimeException("Count must use the original filter");
        }
        return $this->total ?? throw new \RuntimeException("Unexpected count");
    }
}

$db = new ChatDatabase([]);
$owner = ["userId" => "me", "activities" => ["chats" => 7]];
$db->chats = $rows = new PageRows([["id" => "a", "title" => " Ada "]]);
$result = chatList($db, $owner, [
    "contextFilter" => " contacts,appSupport,unknown ", "cursor" => " 2 ", "limit" => "110",
    "sort" => " Relevance ", "sortDirection" => "ASC", "rangeStartIso" => " 2026-03-01 ", "rangeEndIso" => "2026-04-01",
]);
if ($result["chats"] !== 7 || $result["total"] !== 3 || $result["nextCursor"] !== null || $result["items"][0]["title"] !== "Ada"
    || $rows->filter !== [
        "ownerUserId" => "me", "archivedAtIso" => null, "channelType" => ['$in' => ["contact", "appSupport", "supportCase"]],
        "dateIso" => ['$gte' => "2026-03-01", '$lte' => "2026-04-01"],
    ] || $rows->options !== ["sort" => ["unread" => 1, "dateIso" => -1, "id" => 1], "skip" => 2, "limit" => 100]) {
    throw new \RuntimeException("Unexpected combined page");
}
chatList($db, $owner, ["contextFilter" => "contacts"]);
if ($rows->filter["channelType"] !== "contact") {
    throw new \RuntimeException("Contact filter");
}
chatList($db, $owner, ["contextFilter" => "service", "limit" => "1"], true);
if ($rows->filter["channelType"] !== ['$in' => ["appSupport", "supportCase"]] || $rows->options["limit"] !== 100) {
    throw new \RuntimeException("Simple support list");
}
echo "PASS combined contexts keep owner, dates and stable order\n";

foreach (["-2", "2147483648", "1.2", "1e2", "garbage", ""] as $raw) {
    if (bounds(["cursor" => $raw, "limit" => "-1"]) !== [0, 10]) {
        throw new \RuntimeException("Invalid offset $raw");
    }
}
foreach (["{", "{}", '{"id":1}', '{"id":"a","at":1}', '{"id":"a","unread":2147483648}', '{"id":"a","unread":true}'] as $raw) {
    if (chatCursor($raw)) {
        throw new \RuntimeException("Invalid cursor $raw");
    }
}
if (bounds(["cursor" => " +002 ", "limit" => "3"]) !== [2, 3] ||
    page([[]], 7, PHP_INT_MAX) !== ["items" => [[]], "total" => 2147483647, "nextCursor" => "8"]) {
    throw new \RuntimeException("Offset and total bounds");
}
echo "PASS invalid offsets and cursor fields\n";

$anchor = '{"id":"a","at":"when","unread":2}';
$rows->total = PHP_INT_MAX;
foreach (["", $anchor] as $cursor) {
    foreach ([["id" => "a", "dateIso" => "when", "unread" => 2], ["id" => "a"]] as $item) {
        $rows->items = $cursor ? [$item, ["id" => "b"]] : [$item];
        $result = chatList($db, $owner, ["cursor" => $cursor, "limit" => "1"]);
        $expected = isset($item["dateIso"]) ? $anchor : ($cursor ? null : "1");
        if ($result["total"] !== 2147483647 || count($result["items"]) !== 1 || $result["nextCursor"] !== $expected
            || $rows->options["limit"] !== ($cursor ? 2 : 1)) {
            throw new \RuntimeException("Unexpected continuation");
        }
    }
}
echo "PASS missing dates only use numeric cursor on first page\n";

$rows->items = [["id" => "b"]];
foreach (["asc" => '$gt', "desc" => '$lt'] as $direction => $op) {
    foreach ([null, 2] as $unread) {
        $query = ["cursor" => json_encode(["id" => "a", "at" => "d", "unread" => $unread]), "sortDirection" => $direction];
        $result = chatList($db, $owner, $query + ["secondaryFilter" => "relevant"]);
        $choices = [["unread" => $unread, "dateIso" => ['$lt' => "d"]], ["unread" => $unread, "dateIso" => "d", "id" => ['$gt' => "a"]]];
        if ($unread !== null) {
            $choices[] = ["unread" => [$op => $unread]];
            if ($direction === "desc") {
                $choices[] = ["unread" => null];
            }
        } elseif ($direction === "asc") {
            $choices[] = ["unread" => ['$ne' => null]];
        }
        if ($rows->filter['$and'][1]['$or'] !== $choices || $result["nextCursor"] !== null) {
            throw new \RuntimeException("Unexpected relevance window");
        }
        chatList($db, $owner, $query);
        if ($rows->filter['$and'][1]['$or'][0] !== ["dateIso" => [$op => "d"]]) {
            throw new \RuntimeException("Unexpected date window");
        }
    }
}
echo "PASS continuation handles ties and missing unread values\n";

$owner["blockedUserIds"] = [" z "];
$rows->items = [["id" => "r", "ownerUserId" => "me", "memberIds" => [" me ", "b", "b", "", "c", "z"]]];
$db->users = $users = new PageRows([
    ["userId" => "b", "name" => " 🌍 Bob Jones ", "gender" => " WOMAN ", "images" => [null, " ", " image "]], ["userId" => "c"],
]);
$users->countFilter = [
    "userId" => ['$in' => ["me", "b", "c", "z"], '$nin' => ["z"]], "blockedUserIds" => ['$ne' => "me"],
];
$users->total = 3;
$read = static function (string $suffix, string $query = "?userId=me") use ($owner, $db): array {
    $path = "/activities/chats" . $suffix;
    $ctx = snapshotContext($owner, $path . $query, database: $db);
    chats($ctx->server);
    return readRoom($ctx, $path);
};
$path = "/r/members/page";
$result = $read($path, "?userId=me&limit=1&cursor=" . urlencode('{"id":"a"}'));
if ($result !== ["items" => [[
    "id" => "b", "name" => "🌍 Bob Jones", "initials" => "🌍B", "gender" => "woman", "imageUrl" => "image", "status" => "accepted",
]], "total" => 3, "nextCursor" => '{"id":"b"}']
    || $users->filter !== ['$and' => [$users->countFilter, ["userId" => ['$gt' => "a"]]]] || $users->options["limit"] !== 2) {
    throw new \RuntimeException("Unexpected roster continuation");
}
$users->items = [["userId" => "c"], ["userId" => "d", "initials" => "DD"]];
$last = $read($path);
if (array_column($last["items"], "initials") !== ["C", "DD"] || $last["nextCursor"] !== null) {
    throw new \RuntimeException("Unexpected final members");
}
$users->failed = true;
expectRoomStatus(503, fn() => $read($path));
if ($read($path, "?userId=me&pendingOnly=true")["total"] !== 0) {
    throw new \RuntimeException("Unexpected pending members");
}
unset($rows->items[0]["memberIds"]);
if ($read($path)["total"] !== 0) {
    throw new \RuntimeException("Unexpected empty roster");
}
echo "PASS cursor keeps roster filters, skips pending and empty rosters\n";

$rows->failed = true;
foreach (["", "/page", "/by-id/r", "/r/members/page", "/r/header-sync"] as $path) {
    expectRoomStatus(400, fn() => $read($path, ""));
    expectRoomStatus(503, fn() => $read($path));
}
echo "PASS room read failures return service unavailable\n";
