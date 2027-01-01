<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatDatabase.php";
require __DIR__ . "/support/ChatRooms.php";

foreach ([["", "CH"], [" \t ", "CH"], ["ő", "Ő"], ["🌍b", "🌍B"], ["  Éva M  Nagy ", "ÉN"]] as [$name, $expected]) {
    if (chatInitials([], $name) !== $expected || chatInitials(["initials" => "ID"], $name) !== "ID") {
        throw new \RuntimeException("Wrong initials for $name");
    }
}

$case = fn(array $row) => chatView($row, [], ["userId" => "me"])["supportCase"];
if ($case(["id" => "plain"]) !== null) {
    throw new \RuntimeException("Unexpected support case");
}
foreach ([["id" => "c-support-admin-42"], ["channelType" => " SUPPORTCASE "],
    ["supportCase" => ["status" => "other", "assignee" => ["userId" => "  "]]]] as $row) {
    if ($case($row) !== ["status" => "pending", "assignee" => null, "updatedAtIso" => ""]) {
        throw new \RuntimeException("Wrong support defaults");
    }
}
foreach (["Warned", "Picked", "Solved", "Blocked"] as $status) {
    $record = ["status" => " $status ", "internal" => "private", "updatedAtIso" => " now ",
        "assignee" => ["userId" => " a ", "name" => " Ada ", "initials" => " A ", "internal" => "private"]];
    if ($case(["supportCase" => $record]) !== ["status" => strtolower($status),
        "assignee" => ["userId" => "a", "name" => "Ada", "initials" => "A"], "updatedAtIso" => "now"]) {
        throw new \RuntimeException("Wrong support fields");
    }
}
echo "PASS normalized public support fields\n";

foreach ([
    [" IMAGE ", " ", "Sent an image"],
    ["event", " ", "Shared an event"],
    ["asset", " ", "Shared an asset"],
    ["voice", " ", "Sent a voice clip"],
    ["poll", " ", "Created a poll"],
    ["link", " ", "Shared a link"],
    ["doc", " Notes ", "Notes"],
    ["file", " ", "Shared an attachment"],
] as [$kind, $title, $expected]) {
    $row = ["sentAtIso" => "now", "attachments" => [["type" => $kind, "title" => $title], ["type" => "poll"]]];
    if (messagePreview(["text" => " "] + $row)["lastMessage"] !== $expected
        || messagePreview(["text" => " hi "] + $row)["lastMessage"] !== "hi") {
        throw new \RuntimeException("Wrong preview for " . $kind);
    }
}
$deleted = messagePreview(["sentAtIso" => "then", "deletedAtIso" => "now", "subjectUserId" => "b", "text" => "secret"]);
if ($deleted["lastMessage"] !== "Deleted a message" || $deleted["lastSubjectUserId"] !== null
    || messagePreview(["sentAtIso" => "now"])["lastMessage"] !== "") {
    throw new \RuntimeException("Deleted and empty message previews");
}

$notice = messagePreview(["text" => "joined", "subjectUserId" => "b", "sentAtIso" => "then"]);
$next = messagePreview(["id" => "m", "text" => " hello ", "senderAvatar" => ["id" => "a"], "sentAtIso" => "now"]) + $notice;
if ($next["lastMessageId"] !== "m" || $notice["lastSubjectUserId"] !== "b" || $next["lastSubjectUserId"] !== null
    || $next["lastMessage"] !== "hello" || $next["lastSenderId"] !== "a" || $next["dateIso"] !== "now") {
    throw new \RuntimeException("Normal message must clear the notice subject");
}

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
    public array $filter, $options, $pipeline;
    public function aggregate(mixed $pipeline, array $options = []): PageCursor
    {
        $this->pipeline = $pipeline;
        if ($this->failed) {
            throw new \MongoDB\Driver\Exception\RuntimeException("offline");
        }
        return new PageCursor($this->items);
    }
    public int $lookups = 0;
    public array $targets = [], $seeks = [];
    public int $newer = 0;
    public function findOne(array|object $filter = [], array $options = []): ?array
    {
        $this->lookups++;
        if (isset($filter["chatId"])) {
            $this->seeks[] = [$filter, $options];
            return array_shift($this->targets);
        }
        foreach ($this->find($filter, $options) as $row) {
            if ($row["userId"] !== $filter["userId"]) {
                continue;
            }
            if (!isset($filter["blockedUserIds"]) || !in_array($filter["blockedUserIds"]['$ne'], blockedIds($row), true)) {
                return $row;
            }
        }
        return null;
    }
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
        if (isset($filter["chatId"], $filter['$or'])) return $this->newer;
        if ($filter !== $this->countFilter) {
            throw new \RuntimeException("Count must use the original filter");
        }
        return $this->total ?? throw new \RuntimeException("Unexpected count");
    }
}

function checkTargetHistory(): void
{
    $me = ["userId" => "me"];
    $db = new ChatDatabase([]);
    $db->chats = new SnapshotRows();
    $db->chats->rows = [["id" => "room", "ownerUserId" => "me"]];
    $db->users = new PageRows([["userId" => "peer"]]);
    $db->userNotifications = new PageRows([]);
    $db->userNotifications->countFilter = ["recipientUserId" => "me", "readAtIso" => null, "hiddenByBlock" => ['$ne' => true]];
    $db->userNotifications->total = 2;
    $at = "2026-01-03T08:00:00Z";
    $item = fn($id) => ["id" => $id, "sentAtIso" => $at, "senderAvatar" => ["id" => "peer"]];
    $messages = $db->chatMessages = new PageRows([$item("0"), $item("b"), $item("a")]);
    $messages->targets = [$item("0"), $item("z"), $item("0"), $item("0"), null, $item("0"), null];
    $messages->countFilter = ["chatId" => "room"];
    $messages->newer = 14001;
    $messages->total = 14005;
    $ctx = snapshotContext($me, "/activities/chats/room/messages?userId=me", null, $db);
    $read = fn($cursor) => history($ctx, $me, " room ", ["targetMessageId" => " 0 ", "limit" => "2", "cursor" => $cursor], false);
    $page = $read("  ");
    if ($page["total"] !== 14005 || $page["notificationUnread"] !== 2 || count($page["items"]) !== 2
        || $messages->seeks[0][0] !== ["chatId" => "room", "id" => "0"]
        || $messages->seeks[1][1]["projection"] !== ["_id" => 0, "id" => 1, "sentAtIso" => 1]
        || $messages->seeks[1][1]["skip"] !== 1 || $messages->seeks[1][1]["sort"] !== ["sentAtIso" => 1, "id" => 1]
        || $messages->seeks[1][0]['$or'][1]["id"] !== ['$gt' => "0"]
        || $messages->filter['$and'][1]['$or'][1]["id"] !== ['$lt' => "z"]
        || json_decode($page["nextCursor"], true) !== ["id" => "b", "at" => $at]) {
        throw new \RuntimeException("Wrong target boundary");
    }
    $messages->items = [$item("a")];
    if ($read($page["nextCursor"])["nextCursor"] !== null || $messages->filter['$and'][1]['$or'][1]["id"] !== ['$lt' => "b"]) {
        throw new \RuntimeException("Repeated target seek");
    }
    if ($read("")["total"] !== 1) throw new \RuntimeException("Missing boundary");
    $messages->newer = 1;
    if ($read("")["total"] !== 1) throw new \RuntimeException("First page");
    try {
        $read("");
        throw new \RuntimeException("Missing target should fail");
    } catch (Rejected $error) {
        if ($error->getCode() !== 404) throw $error;
    }
}
checkTargetHistory();
echo "PASS message target, tie breaker and continuation\n";

function checkArchivedHistory(): void
{
    $sent = "2026-01-03T08:00:00Z";
    $first = "2026-01-03T08:00:01.100000001Z";
    $last = "2026-01-03T08:00:01.100000002Z";
    $me = ["userId" => "me"];
    $db = new ChatDatabase([]);
    $db->chats = new SnapshotRows();
    $db->users = new PageRows([$me]);
    $db->userNotifications = new PageRows([]);
    $db->userNotifications->countFilter = ["recipientUserId" => "me", "readAtIso" => null, "hiddenByBlock" => ['$ne' => true]];
    $db->userNotifications->total = 2;
    $messages = $db->chatMessages = new PageRows([]);
    $messages->total = 2;
    $item = [
        "id" => "m", "senderAvatar" => ["id" => "me"], "sentAtIso" => $sent, "text" => "last", "editedAtIso" => $last,
        "previousText" => [["text" => "original"], ["text" => "first", "editedAtIso" => $first], ["text" => "invalid", "editedAtIso" => "bad"], ["text" => "invalid", "editedAtIso" => 1], null],
    ];
    $ctx = snapshotContext($me, "/activities/chats/room/messages?userId=me", null, $db);
    foreach ([$sent => "original", "2026-01-03T10:00:01.1+02:00" => "original", $first => "first", $last => "last"] as $cutoff => $expected) {
        $db->chats->archive = ["id" => "room", "ownerUserId" => "me", "archivedAtIso" => $cutoff];
        $messages->items = [$item];
        $messages->countFilter = ["chatId" => "room", "sentAtIso" => ['$lte' => $cutoff]];
        $page = history($ctx, $me, "room", ["limit" => "1", "cursor" => '{"id":"ignored"}'], true);
        if ($messages->filter !== $messages->countFilter || $page["items"][0]["text"] !== $expected
            || !$page["items"][0]["mine"] || $page["read"] !== null
            || chatCursor($page["nextCursor"])["at"] !== $sent) {
            throw new \RuntimeException("Wrong archive at $cutoff");
        }
    }
    $messages->items = [["sentAtIso" => "", "editedAtIso" => "bad", "previousText" => []] + $item, $item];
    $next = history($ctx, $me, "room", ["limit" => "1", "cursor" => $page["nextCursor"]], true);
    $expectedFilter = ['$and' => [$messages->countFilter, ['$or' => [
        ["sentAtIso" => ['$lt' => $sent]], ["sentAtIso" => $sent, "id" => ['$lt' => "m"]],
    ]]]];
    if ($messages->filter !== $expectedFilter || $next["items"][0]["text"] !== "Message unavailable"
        || $next["nextCursor"] !== '{"id":"m"}' || $next["read"] !== null) {
        throw new \RuntimeException("Archive boundary lost on continuation");
    }
    $db->chats->rows = [["id" => "room", "ownerUserId" => "me"]];
    $messages->items = [$item];
    $messages->countFilter = ["chatId" => "room"];
    $own = history($ctx, $me, "room", ["cursor" => $page["nextCursor"]], true);
    if ($own["read"] !== null || !$own["items"][0]["mine"]) {
        throw new \RuntimeException("A previous page of my own messages must not trigger a read receipt");
    }
}
checkArchivedHistory();
echo "PASS nanosecond archive cutoff across pages without marking read\n";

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
chatList($db, $owner, ["contextFilter" => "service"]);
if ($rows->filter["channelType"] !== ['$in' => ["appSupport", "supportCase"]]) {
    throw new \RuntimeException("Support filter");
}
chatList($db, $owner, ["contextFilter" => "service", "limit" => "1", "cursor" => "5", "sort" => "relevance"], true);
if ($rows->filter !== $rows->countFilter || $rows->options !== ["sort" => ["dateIso" => -1, "id" => 1], "skip" => 0, "limit" => 100]) {
    throw new \RuntimeException("Simple support list");
}
echo "PASS combined contexts keep owner, dates and stable order\n";

foreach (["-2", "2147483648", "1.2", "1e2", "garbage", ""] as $raw) {
    if (bounds(["cursor" => $raw, "limit" => "-1"]) !== [0, 10]) {
        throw new \RuntimeException("Invalid offset $raw");
    }
}
if (chatCursor('{"id":"0","at":null,"unread":null}')["id"] !== "0") {
    throw new \RuntimeException("Missing sort values must preserve the member cursor");
}
foreach (["{", "{}", '{"id":1}', '{"id":"a","at":1}', '{"id":"a"}{}',
    '{"id":"a","unread":1.0}', '{"id":"a","unread":1e0}',
    '{"id":"a","unread":2147483648}', '{"id":"a","unread":true}'] as $raw) {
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

$admin = $owner + ["hostTier" => " Admin ", "workspaceGroupId" => "team"];
$query = ["contextFilter" => "service", "adminServiceOnly" => "TRUE", "limit" => "1"];
$reverse = ["rangeStartIso" => "2026-04-02", "rangeEndIso" => "2026-04-01T10:00"];
foreach ([$reverse, $query + $reverse] as $q) {
    $empty = chatList($db, $owner, $q);
    if ($empty["total"] !== 0 || $empty["nextCursor"] !== null || $empty["chats"] !== 7) {
        throw new \RuntimeException("Reversed dates should not query storage");
    }
}
if (chatList($db, [], [])["total"] !== 0) {
    throw new \RuntimeException("Missing owner");
}
expectRoomStatus(403, fn() => chatList($db, $owner, $query));
$rows->failed = false;
$rows->items = [["metadata" => [["total" => 5]], "items" => [["id" => "case"]]]];
$result = chatList($db, $admin, $query + [
    "rangeStartIso" => "2026-03-01", "rangeEndIso" => "2026-04-01T01:00:00.123456+01:00",
    "secondaryFilter" => "relevant", "sortDirection" => "ASC", "supportCaseFilter" => " Solved ",
]);
$stages = $rows->pipeline;
if ($result["total"] !== 5 || $result["nextCursor"] !== "1" || $result["items"][0]["id"] !== "case"
    || $stages[0]['$match']["supportBaseGroupId"] !== "team" || $stages[3]['$group']["_id"] !== '$id'
    || $stages[5]['$match'] !== [
        "dateIso" => ['$gte' => "2026-03-01T00:00:00Z", '$lte' => "2026-04-01T00:00:00.123Z"], "supportCase.status" => "solved",
    ] || $stages[6]['$facet']["items"] !== [['$sort' => ["unread" => 1, "dateIso" => -1, "id" => 1]], ['$skip' => 0], ['$limit' => 1]]) {
    throw new \RuntimeException("Support page must filter after selecting the viewer copy");
}
$rows->items = [];
$empty = chatList($db, ["userId" => "admin-demo-ava"], $query + ["rangeStartIso" => "2026-02-30", "rangeEndIso" => "invalid"]);
if ($empty["total"] !== 0 || count($rows->pipeline) !== 6) {
    throw new \RuntimeException("Invalid dates must not constrain the query");
}
$rows->items = [["metadata" => [], "items" => []]];
$result = chatList($db, ["userId" => "a", "statusText" => "ADMIN WORKSPACE"], $query + [
    "rangeStartIso" => "1970-01-01T00:00:00Z", "rangeEndIso" => "1970-01-01",
]);
if ($result["total"] !== 0 || $rows->pipeline[5]['$match'] !== ["dateIso" => ['$gte' => "1970-01-01T00:00:00Z"]]) {
    throw new \RuntimeException("Explicit epoch timestamp is valid");
}
echo "PASS support pages pick viewer copy before filtering status and dates\n";

$ctx = snapshotContext($owner, "/activities/chats/r/header-sync?userId=me", database: $db);
chats($ctx->server);
$users->failed = false;
foreach ([
    [["a", "me"], ["blockedUserIds" => ["me"]], "Alex"], [["me"], ["blockedUserIds" => ["me"]], "A member"],
    [["a"], ["blockedUserIds" => ["me"]], "A member"], [["me"], [], "Alex"],
    [["a", "me"], ["status" => "d"], "A member"], [["me"], ["profileStatus" => "DELETED"], "A member"],
    [["me"], null, "A member"],
] as [$members, $profile, $name]) {
    $rows->items = [["id" => "r", "ownerUserId" => "me", "channelType" => "event", "memberIds" => $members,
        "lastSubjectUserId" => "a", "lastMessage" => "joined."]];
    $users->items = $profile === null ? [] : [["userId" => "a", "name" => " Alex "] + $profile];
    foreach (["page", "by-id/r", "r/header-sync"] as $path) {
        $result = readRoom($ctx, "/activities/chats/" . $path);
        $item = $path === "page" ? $result["items"][0] : $result;
        if ($item["lastMessage"] !== "$name joined." || isset($item["lastSubjectUserId"])
            || !in_array("a", $users->filter["userId"]['$in'], true)) {
            throw new \RuntimeException("Unexpected member notice on $path");
        }
    }
}
$users->failed = true;
expectRoomStatus(503, fn() => readRoom($ctx, "/activities/chats/r/header-sync"));
echo "PASS membership and visibility in member notice previews\n";

$rows->items = [[
    "id" => "r", "ownerUserId" => "me", "memberIds" => ["me", "bob", "c"], "channelType" => "contact", "contactGroup" => true,
    "title" => "Bob", "avatar" => "B", "lastSenderId" => "bob", "invitedByUserId" => "bob", "lastMessage" => "hello",
]];
$users->failed = false;
$view = "/activities/chats/by-id/r";
$header = "/activities/chats/r/header-sync";
foreach ([false, true] as $incoming) {
    $owner["blockedUserIds"] = $incoming ? [] : [" bob "];
    $users->items = [$owner, ["userId" => "bob", "blockedUserIds" => $incoming ? ["me"] : []], ["userId" => "c"]];
    $ctx = snapshotContext($owner, $view . "?userId=me", database: $db);
    chats($ctx->server);
    $item = readRoom($ctx, "/activities/chats/page")["items"][0];
    if ($item["memberIds"] !== ["me", "c"] || array_column($item["members"], "id") !== ["me", "c"]
        || $item["avatar"] !== "" || $item["title"] !== "" || $item["lastSenderId"] !== "" || $item["lastMessage"] !== "hello"
        || isset($item["invitedByUserId"]) || readRoom($ctx, $view) !== $item) {
        throw new \RuntimeException("Unexpected blocked group member");
    }
    $before = $users->lookups;
    $result = readRoom($ctx, $header);
    if ($result["lastSenderId"] !== null || $result["lastMessage"] !== "hello" || $users->lookups !== $before + (int) $incoming
        || ($incoming && $users->filter !== ["userId" => "bob", "blockedUserIds" => ['$ne' => "me"]])) {
        throw new \RuntimeException("Unexpected blocked header sender");
    }
}
$rows->items[0]["channelType"] = "event";
$rows->items[0]["invitedByUserId"] = "c";
$item = readRoom($ctx, $view);
if ($item["title"] !== "Bob" || $item["invitedByUserId"] !== "c") {
    throw new \RuntimeException("Expected event title and visible inviter");
}
$rows->items[0]["ownerUserId"] = "c";
$rows->items[0]["invitedByUserId"] = "bob";
$users->items[1]["blockedUserIds"] = [];
if (isset(readRoom($ctx, $view)["invitedByUserId"])) {
    throw new \RuntimeException("Unexpected invitation on another copy");
}
expectRoomStatus(404, fn() => readRoom($ctx, $header));
$rows->items[0]["ownerUserId"] = "me";
foreach (["me", "bob", "absent"] as $sender) {
    $rows->items[0]["lastSenderId"] = $sender;
    if (readRoom($ctx, $header)["lastSenderId"] !== ($sender === "absent" ? null : $sender)) {
        throw new \RuntimeException("Unexpected visible header sender");
    }
}
$users->failed = true;
expectRoomStatus(503, fn() => readRoom($ctx, $header));
echo "PASS group privacy across pages, room details and headers\n";

$users->failed = false;
$users->items[0]["integrationAccess"]["clients"]["mock"] = "read";
$users->items[0]["blockedUserIds"] = ["bob"];
$rows->items[0]["lastSenderId"] = "bob";
$db->integrationTokens = new class {
    public function findOneAndUpdate(array $filter, array $update, array $options): array
    {
        return ["_id" => "mock", "ownerUserId" => "me"];
    }
};
$request = new \Workerman\Protocols\Http\Request(
    "GET /integrations/v1/chats/r HTTP/1.1\r\nHost: local\r\nAuthorization: Bearer msc_mock\r\n" .
    "X-MyScoutee-Client-Id: 00000000-0000-0000-0000-000000000000\r\n\r\n"
);
$ctx = new Context($ctx->server, $request, $ctx->connection);
catalog($ctx)->setSettings([]);
$item = clientRequest($ctx, "r");
if ($item["memberIds"] !== ["me", "c"] || $item["lastSenderId"] !== "") {
    throw new \RuntimeException("Integration room must use the same visible profile set");
}
echo "PASS integration room shares the same profile restrictions\n";

$db = new ChatDatabase([]);
$db->users = new PageRows([["userId" => "a", "name" => " Alex ", "images" => ["photo"], "blockedUserIds" => ["me"]], ["userId" => "c"]]);
$notice = ["id" => "m", "subjectUserId" => "a", "text" => "joined.", "sender" => "System"];
$quote = ["id" => "t", "senderId" => "a", "sender" => "Alex", "text" => "Hello"];
$history = [$notice, ["id" => "n", "replyTo" => $notice], ["id" => "p", "replyTo" => $quote],
    ["id" => "q", "deletedAtIso" => "now", "replyTo" => $notice] + $notice,
    ["id" => "r", "replyTo" => ["senderId" => "c"] + $quote]];
$message = [
    "id" => "s", "sender" => "Alex", "senderAvatar" => ["id" => "a", "initials" => "A"], "clientId" => "private", "text" => "hello",
    "readBy" => [["id" => " a "], ["id" => " c "]], "reactions" => [
        ["userId" => " a "], ["userId" => "c", "userName" => " Chris ", "userGender" => " Female ", "emoji" => " ok ", "private" => true],
        ["userId" => "gone", "userName" => "Old", "userInitials" => "O", "emoji" => "hi", "reactedAtIso" => " then "],
    ],
    "attachments" => [
        ["ownerUserId" => " a ", "url" => "private"],
        ["ownerUserId" => "c", "title" => " Photo ", "lifecycleRevision" => 7, "internal" => true, "status" => " unavailable ", "sizeBytes" => 123],
        ["ownerUserId" => "c", "type" => "link"],
    ], "pinnedByUserId" => "a",
];
$history[] = $message;
$history[] = ["id" => "v", "senderAvatar" => ["id" => "c"]] + $message;
$history[] = ["id" => "d", "sender" => "Old", "senderAvatar" => ["id" => "gone", "initials" => "O"], "deletedAtIso" => "now", "deletedByUserId" => "a", "deletedByName" => "Alex"];
foreach ([[["a", "me"], true], [["me"], false], [["a"], false]] as [$members, $visible]) {
    $items = messageViews($db, $history, ["userId" => "me"], ["memberIds" => $members]);
    $expected = $visible ? "Alex joined." : "A member joined.";
    $blocked = $items[5];
    if ($blocked["text"] !== "hello" || $blocked["senderId"] !== "" || $blocked["clientId"] !== ""
        || ($blocked["senderHidden"] ?? null) !== ($visible ? null : true)
        || $blocked["senderName"] !== ($visible ? "Alex" : "") || $blocked["senderImageUrl"] !== ($visible ? "photo" : "")
        || $blocked["pinnedByUserId"] !== "" || array_column($blocked["readBy"], "id") !== ["c"]
        || $blocked["reactions"] !== [
            ["emoji" => "ok", "userId" => "c", "userName" => "Chris", "userInitials" => "", "userGender" => "woman", "reactedAtIso" => ""],
            ["emoji" => "hi", "userId" => "gone", "userName" => "Deleted user", "userInitials" => "DU", "userGender" => "deleted", "reactedAtIso" => "then"],
        ] || $blocked["attachments"] !== []
        || count($items[6]["attachments"]) !== 2 || $items[6]["senderId"] !== "c"
        || $items[6]["attachments"][0]["title"] !== "Photo" || $items[6]["attachments"][0]["status"] !== "unavailable"
        || $items[6]["attachments"][0]["sizeBytes"] !== 123 || $items[6]["attachments"][0]["ownerUserId"] !== "c"
        || array_intersect(["lifecycleRevision", "internal"], array_keys($items[6]["attachments"][0]))
        || $items[6]["attachments"][1]["status"] !== "available" || $items[6]["attachments"][1]["sizeBytes"] !== null
        || $items[7]["senderName"] !== "Deleted user" || $items[7]["senderInitials"] !== "DU" || $items[7]["senderImageUrl"] !== ""
        || $items[7]["deletedByName"] !== "" || $items[7]["deletedByUserId"] !== "") {
        throw new \RuntimeException("Block must hide private fields without dropping the message");
    }
    if ($items[0]["text"] !== $expected || $items[1]["replyTo"] !== ["id" => "m", "sender" => "System", "text" => $expected]
        || $items[2]["replyTo"] !== ["id" => "t", "sender" => $visible ? "Alex" : "", "text" => "Hello"]
        || $items[3]["text"] !== "" || $items[3]["replyTo"] !== null || $items[4]["replyTo"]["sender"] !== "Alex"
        || str_contains(json_encode($items), "subjectUserId") || $db->users->filter["userId"]['$in'] !== ["a", "c", "gone"]) {
        throw new \RuntimeException("Notices and quotes must respect the original membership");
    }
}
