<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

require __DIR__ . "/support/ChatRooms.php";

function chatQueryValidation(): void
{
    $root = "/activities/chats/";
    $owner = ["userId" => "b"];
    foreach ([
        [" /header-sync", ""], ["page", "pendingOnly=invalid"], ["page", "limit=1.5"], ["room/members/page", "adminServiceOnly=yes"],
        ["room/messages", "limit=2147483648"], ["room/header-sync", "knownRevision=fail"],
        ["room/header-sync", "knownRevision=9223372036854775808"], ["room/header-sync", "knownRevision=-9223372036854775809"],
    ] as [$path, $query]) {
        $ctx = snapshotContext($owner, $root . $path . "?userId=b&" . $query);
        chats($ctx->server);
        messages($ctx->server);
        expectRoomStatus(400, fn() => readRoom($ctx, $root . $path));
        if ($ctx->db->chats->queries) throw new \RuntimeException("Page parameters must be checked before room access");
    }
    rejectedSnapshot(400, snapshotContext($owner, "/navigator/contacts/blocked?pendingOnly=no"), true);
    $read = function ($path, $query) use ($owner, $root) {
        $ctx = snapshotContext($owner, $root . $path . "?userId=b&" . $query);
        chats($ctx->server);
        $ctx->db->chats->rows = [["id" => "room", "ownerUserId" => "b", "memberIds" => ["b"], "revision" => 3]];
        $result = readRoom($ctx, $root . $path);
        if ($ctx->db->users->queries) throw new \RuntimeException("Unexpected profile lookup");
        return $result;
    };
    foreach (["", "3", "9223372036854775807", "-9223372036854775808"] as $value) {
        if ($read("room/header-sync", "knownRevision=" . $value)["changed"] !== ($value !== "3")) {
            throw new \RuntimeException("Incorrect known revision");
        }
    }
    foreach (["1", "true", "T", "t", "True", "TRUE"] as $value) {
        if ($read("room/members/page", "pendingOnly=" . $value . "&adminServiceOnly=F")["total"] !== 0) {
            throw new \RuntimeException("Expected pending-only member page");
        }
    }
}
chatQueryValidation();

function rejectedSnapshot(int $status, Context $ctx, bool $blocked = false): void
{
    try {
        $blocked ? blockedPage($ctx) : accessSnapshot($ctx);
    } catch (Rejected $error) {
        if ($error->getCode() === $status) {
            return;
        }
        throw $error;
    }
    throw new \RuntimeException("Expected $status from chat access");
}

$owner = ["userId" => "b", "contactRequestsPending" => 1, "blockedUserIds" => [" z ", null, ""]];
$ctx = snapshotContext($owner);
$event = ["leftUserId" => "a", "rightUserId" => "b", "requestedBy" => "a", "status" => "pending", "eventId" => "e"];
$ctx->db->chatAccess->rows = [
    ["_id" => "expired", "expiresAtIso" => "2000-01-01T00:00:00Z"] + $event,
    ["_id" => "closed", "status" => "approved"] + $event,
    ["_id" => "outgoing", "leftUserId" => "b", "rightUserId" => "a"] + $event,
    ["_id" => "archived", "status" => "archived"] + $event,
    ["_id" => "group", "leftUserId" => "b", "rightUserId" => "a", "status" => "approved", "message" => "Hello",
        "groupChatId" => "g", "version" => 3, "requestedAtIso" => "2026-01-01", "decidedAtIso" => "2026-01-02"],
    ["_id" => "active", "requestedAtIso" => "2026-02-01", "expiresAtIso" => "2999-01-01T00:00:00Z"] + $event,
];
foreach (["missing", "deleted", "old", "z", "blocked", "foreign"] as $uid) {
    $ctx->db->chatAccess->rows[] = ["_id" => $uid, "leftUserId" => $uid] + $event;
}
$ctx->db->users->rows = [
    ["userId" => "a", "gender" => " woman ", "images" => [["private" => true]]],
    ["userId" => "deleted", "profileStatus" => "DELETED"], ["userId" => "old", "deletedAtIso" => "yesterday"],
    ["userId" => "z"], ["userId" => "blocked", "blockedUserIds" => [" b "]], ["userId" => "foreign", "workspaceGroupId" => "other"],
];
$result = accessSnapshot($ctx);
$records = $result["records"];
if (array_column($records, "id") !== ["active", "group"] || $result["contacts"] !== [] || isset($result["chat"])
    || $result["pendingCount"] !== 1 || $result["blockedCount"] !== 1 || $records[0]["eventId"] !== "e"
    || $records[0]["contact"]["gender"] !== "woman" || $records[0]["contact"]["name"] !== "Contact"
    || $records[0]["contact"]["avatarUrl"] !== "" || $records[0]["contact"]["updatedAtIso"] !== "2026-02-01"
    || $records[1]["contact"]["updatedAtIso"] !== "2026-01-02" || $records[1]["groupChatId"] !== "g"
    || $records[1]["message"] !== "Hello" || $ctx->db->chatAccess->queries !== [['$or' => [["leftUserId" => "b"], ["rightUserId" => "b"]]]]) {
    throw new \RuntimeException("Unexpected chat access snapshot");
}
echo "PASS snapshot visibility and contact cards\n";

foreach (["", "anonymousUser"] as $uid) {
    $anonymous = snapshotContext(["userId" => $uid]);
    rejectedSnapshot(401, $anonymous);
    if ($anonymous->db->chatAccess->queries) {
        throw new \RuntimeException("Anonymous database read");
    }
}
$ctx->db->chatAccess->failed = true;
rejectedSnapshot(503, $ctx);
$ctx->db->chatAccess->failed = false;
$ctx->db->users->failed = true;
rejectedSnapshot(503, $ctx);
rejectedSnapshot(503, $ctx, true);
$ctx->db->users->libraryFailure = true;
rejectedSnapshot(503, $ctx);
rejectedSnapshot(503, $ctx, true);
echo "PASS anonymous access and failed reads\n";

$owner["blockedUserIds"] = ["missing", " a ", "b"];
$ctx = snapshotContext($owner, "/navigator/contacts/blocked?limit=2");
$ctx->db->users->rows = [["userId" => "a", "name" => " A ", "initials" => "A", "city" => "Paris", "images" => ["first", "second"]]];
$page = blockedPage($ctx);
$empty = snapshotContext($owner, "/navigator/contacts/blocked?cursor=3");
if ($page["items"] !== [["id" => "missing"], ["id" => "a", "name" => "A", "avatarUrl" => "first", "initials" => "A", "city" => "Paris"]]
    || $page["total"] !== 3 || $page["nextCursor"] !== "2" || $ctx->db->users->queries !== [["userId" => ['$in' => ["missing", "a"]]]]
    || blockedPage($empty) !== ["items" => [], "total" => 3, "nextCursor" => null] || $empty->db->users->queries) {
    throw new \RuntimeException("Incorrect blocked page");
}
echo "PASS blocked page order and cursor\n";

$db = snapshotContext($owner)->db;
$owner = ["userId" => "b"];
$db->users->rows = [["userId" => "a"], ["userId" => "other"]];
$pending = ["_id" => "pair", "leftUserId" => "a", "rightUserId" => "b", "requestedBy" => "b", "status" => "pending", "version" => 3];
foreach ([["requestedBy" => "a"], ["status" => "rejected"], ["leftUserId" => "other"],
          ["eventId" => "e"], ["groupChatId" => "other"], ["status" => "archived"]] as $change) {
    $db->chatAccess->rows = [$change + $pending];
    if (isset(readAccessSnapshot($db, $owner, "b", "a", "")["chat"])) {
        throw new \RuntimeException("Unexpected room");
    }
}
$db->chatAccess->rows = [$pending];
$db->users->rows[0]["blockedUserIds"] = ["b"];
if (isset(readAccessSnapshot($db, $owner, "b", "a", "")["chat"]) || $db->chats->queries) {
    throw new \RuntimeException("Read a hidden room");
}
unset($db->users->rows[0]["blockedUserIds"]);
$room = ["id" => "c-contact-YQpi.4", "ownerUserId" => "b", "memberIds" => ["a", "b"]];
$db->chats->rows = [$room];
if (readAccessSnapshot($db, $owner, "b", "a", "")["chat"]["id"] !== $room["id"]
    || $db->chats->queries !== [["ownerUserId" => "b", "id" => $room["id"], "archivedAtIso" => null]]) {
    throw new \RuntimeException("Incorrect pending version or owner");
}
$db->chatAccess->rows = [["status" => "approved", "requestedBy" => "a"] + $pending];
if (isset(readAccessSnapshot($db, $owner, "b", "a", "")["chat"])) {
    throw new \RuntimeException("Missing peer copy");
}
$db->chats->rows[] = ["ownerUserId" => "a"] + $room;
if (readAccessSnapshot($db, $owner, "b", "a", "")["chat"]["id"] !== $room["id"]) {
    throw new \RuntimeException("Missing approved room");
}
$db->chatAccess->rows[0]["groupChatId"] = "g";
$db->chats->rows = [["id" => "g"] + $room];
if (readAccessSnapshot($db, $owner, "b", "a", "g")["chat"]["id"] !== "g"
    || isset(readAccessSnapshot($db, $owner, "b", "a", null)["chat"])) {
    throw new \RuntimeException("Incorrect group");
}
echo "PASS only current, visible rooms after changes\n";

foreach ([["", [], 404], ["b", [], 404], ["a", ["action" => 1], 400], ["a", ["message" => []], 400],
          ["a", ["groupChatId" => false], 400], ["a", ["version" => true], 400]] as [$target, $command, $status]) {
    try {
        changeAccess($ctx, "b", $target, $command);
        throw new \RuntimeException("Unexpected transaction");
    } catch (Rejected $error) {
        if ($error->getCode() !== $status) {
            throw $error;
        }
    }
}
echo "PASS invalid targets and commands before transaction\n";

$ctx = snapshotContext(["userId" => "b"], "/activities/chats/by-id/room?userId=b");
chats($ctx->server);
$db = $ctx->db;
$room = ["id" => "room", "ownerUserId" => "b", "channelType" => "contact", "memberIds" => ["a", "b"], "unread" => 7];
$db->chats->rows = [$room];
$db->users->rows = [["userId" => "a", "name" => "Alice"], ["userId" => "b"]];
$view = "/activities/chats/by-id/room";
$header = "/activities/chats/room/header-sync";
$result = readRoom($ctx, $view);
if ($result["unread"] !== 7 || $result["members"][0]["name"] !== "Alice" || count($db->users->queries) !== 1) {
    throw new \RuntimeException("Unexpected room or redundant profile reads");
}
foreach ([0 => "b", 1 => "a"] as $index => $blocked) {
    $db->users->rows[$index]["blockedUserIds"] = [" $blocked "];
    foreach ([$view, $header] as $path) {
        expectRoomStatus(404, fn() => readRoom($ctx, $path));
    }
    unset($db->users->rows[$index]["blockedUserIds"]);
}
$db->users->failed = true;
expectRoomStatus(503, fn() => readRoom($ctx, $header));
$db->users->libraryFailure = true;
expectRoomStatus(503, fn() => readRoom($ctx, $header));
foreach ([["contactGroup" => true], ["memberIds" => ["b"]], ["channelType" => "event"]] as $override) {
    $db->chats->rows = [$override + $room];
    if (readRoom($ctx, $header)["unread"] !== 7) {
        throw new \RuntimeException("Personal blocks must not hide groups");
    }
}
$db->users->failed = $db->users->libraryFailure = false;
if (readRoom($ctx, $view)["members"][0]["name"] !== "Alice") {
    throw new \RuntimeException("Missing event members");
}
echo "PASS fresh block checks on direct rooms and header sync\n";

$me = ["userId" => "b"];
$other = ["ownerUserId" => "a", "memberIds" => ["b"], "channelType" => "event"];
$db->chats->rows = [$other, $room];
if (requireChat($db, $me, " room ")[0] !== $room) {
    throw new \RuntimeException("Expected owner copy");
}
$db->chats->rows = [["ownerUserId" => "a", "channelType" => "supportCase"]];
expectRoomStatus(404, fn() => requireChat($db, $me, "room"));
$admin = ["admin" => true] + $me;
expectRoomStatus(404, fn() => requireChat($db, $admin + ["workspaceGroupId" => "foreign"], "room"));
if (requireChat($db, $admin, "room")[0]["ownerUserId"] !== "a") {
    throw new \RuntimeException("Missing local support case");
}
foreach ([["channelType" => " SupportCASE "], ["supportCase" => []], ["id" => "c-support-admin-42"]] as $shape) {
    $case = $shape + ["ownerUserId" => "a", "memberIds" => [" b "], "supportBaseGroupId" => "g"];
    $db->chats->rows = [$case];
    foreach ([$me, ["userId" => "admin-demo-ava"], ["userId" => "ops", "statusText" => "Admin workspace"]] as $person) {
        if (requireChat($db, $person + ["workspaceGroupId" => "g"], "room")[0] !== $case) {
            throw new \RuntimeException("Missing local case");
        }
    }
    foreach ([$admin, $me + ["hostTier" => "Admin"]] as $foreign) {
        expectRoomStatus(404, fn() => requireChat($db, $foreign + ["workspaceGroupId" => "other"], "room"));
    }
}
$db->chats->rows = [["ownerUserId" => "a", "channelType" => "appSupport"]];
expectRoomStatus(404, fn() => requireChat($db, $me + ["hostTier" => "Admin"], "room"));
if (requireChat($db, $admin, "room")[0]["ownerUserId"] !== "a") {
    throw new \RuntimeException("Expected configured support administrator");
}
expectRoomStatus(401, fn() => requireChat($db, [], "room"));
expectRoomStatus(404, fn() => requireChat($db, $me, " "));
$db->chats->rows = [];
expectRoomStatus(404, fn() => requireChat($db, $me, "room", true));
$archive = ["ownerUserId" => "b", "memberIds" => ["a", "b"]];
foreach (["bad", "2026-13-03T08:00:00Z", "2026-01-03", "2026-01-03T08:00:00", "2026-02-31T08:00:00Z"] as $stamp) {
    $db->chats->archive = $archive + ["archivedAtIso" => $stamp];
    expectRoomStatus(404, fn() => requireChat($db, $me, "room", true));
}
$db->chats->archive = $archive + ["archivedAtIso" => "2026-01-03T08:00:00+02:00"];
expectRoomStatus(404, fn() => requireChat($db, $me, "room"));
[$history, $copies] = requireChat($db, $me, "room", true);
if ($history["memberIds"] !== [] || $copies !== [] || $db->chats->archive["memberIds"] !== ["a", "b"]) {
    throw new \RuntimeException("History must not expose the live roster");
}
$db->chats->archive["ownerUserId"] = "a";
expectRoomStatus(404, fn() => requireChat($db, $me, "room", true));
echo "PASS owner copy and workspace scope\n";

$child = ["userId" => "child", "accountUserId" => " b "];
$ctx = snapshotContext($child, $header . "?userId=child");
chats($ctx->server);
$db = $ctx->db;
$db->chats->rows = [["id" => "room", "ownerUserId" => "b", "channelType" => "contact", "unread" => 7]];
expectRoomStatus(401, fn() => readRoom($ctx, $header));
if ($db->chats->queries !== [["ownerUserId" => "b", "id" => "room", "channelType" => "contact"]]
    || $db->users->queries !== [["userId" => "b"]]) {
    throw new \RuntimeException("Unexpected account lookup");
}
$db->users->failed = true;
expectRoomStatus(503, fn() => readRoom($ctx, $header));
$db->users->failed = false;
$db->users->rows = [["userId" => "b"]];
if (readRoom($ctx, $header)["unread"] !== 7) {
    throw new \RuntimeException("Missing parent header");
}
$db->accessPolicyDefinitions->rows = [["permission" => "chat.message.delete", "resourceType" => "chat", "grants" => []]];
foreach (["child" => 404, "b" => 404, "other" => 403] as $subject => $status) {
    $request = snapshotContext($child, "/activities/chats/room/messages?userId=$subject", [], $db);
    expectRoomStatus($status, fn() => writeMessage($request, $child, "room", [], "delete", "missing"));
    $pipeline = array_pop($db->accessPolicyDefinitions->queries);
    if ($pipeline[2]['$lookup']["pipeline"][0]['$match']["subjectUserId"] !== "b") {
        throw new \RuntimeException("Wrong permission subject");
    }
}
$db->chats->rows = [["ownerUserId" => "child", "channelType" => "event", "unread" => 3]];
if (readRoom($ctx, $header)["unread"] !== 3 || $ctx->delegated !== $child) {
    throw new \RuntimeException("Event profile changed");
}
echo "PASS account ownership for contact headers and message grants\n";

function openContext(string $target = " a "): Context
{
    $ctx = snapshotContext(["userId" => "child", "accountUserId" => "b"], "/activities/chats/contact",
        ["targetUserId" => $target]);
    $ctx->db->chatAccess->rows = [["version" => 3]];
    $ctx->db->users->rows = [["userId" => "a", "name" => "🌍anna Test"], ["userId" => "b", "name" => "🌍b"]];
    return $ctx;
}

foreach ([true, false] as $shared) {
    $ctx = openContext();
    $db = $ctx->db;
    $peer = ["ownerUserId" => "a", "id" => $shared ? "room" : "other"] + $room;
    $db->chats->rows = [$room, $peer];
    $id = $shared ? "room" : "c-contact-YQpi.3";
    $db->chats->latest = [["id" => $id, "lastMessage" => "latest", "unread" => 9] + $room];
    $result = contactChat($ctx);
    if ($result["id"] !== $id || $result["unread"] !== 9 || $result["lastMessage"] !== "latest"
        || $db->chatAccess->queries !== [["_id" => "1:ab", "status" => "approved"]]
        || $db->chats->queries[1] !== ["id" => $id, "archivedAtIso" => null]
        || count($db->chats->writes) !== ($shared ? 0 : 2)) {
        throw new \RuntimeException("Unexpected contact reopen");
    }
    foreach ($db->chats->writes as $i => [$key, $change, $options]) {
        $fields = $change['$setOnInsert'];
        if (array_keys($change) !== ['$setOnInsert'] || $fields["id"] !== $id || !$options["upsert"]
            || $fields["ownerUserId"] !== ["a", "b"][$i] || $fields["memberIds"] !== ["a", "b"]
            || $fields["avatar"] !== ["🌍B", "🌍T"][$i]) {
            throw new \RuntimeException("Unexpected overwrite or avatar");
        }
    }
}
$ctx = openContext();
$ctx->db->users->latest = [["userId" => "a", "blockedUserIds" => ["b"]], ["userId" => "b"]];
$ctx->db->chats->latest = [$room];
expectRoomStatus(404, fn() => contactChat($ctx));
echo "PASS fresh contact snapshot, split rooms and blocks during reopen\n";

foreach (["", "b"] as $invalid) {
    expectRoomStatus(400, fn() => contactChat(openContext($invalid)));
}
$ctx = openContext();
$ctx->delegated = ["userId" => ""];
expectRoomStatus(401, fn() => contactChat($ctx));
$ctx = openContext();
$ctx->db->chatAccess->rows = [];
expectRoomStatus(403, fn() => contactChat($ctx));
$ctx = openContext();
$ctx->db->users->rows[1]["deletedAtIso"] = "old";
expectRoomStatus(404, fn() => contactChat($ctx));
$ctx->db->users->rows = [];
expectRoomStatus(404, fn() => contactChat($ctx));
foreach (["chatAccess", "users", "chats"] as $name) {
    $ctx = openContext();
    $ctx->db->$name->failed = true;
    expectRoomStatus(503, fn() => contactChat($ctx));
}
foreach ([1, 2] as $step) {
    $ctx = openContext();
    $ctx->db->users->rows = [["userId" => "a", "initials" => "A"], ["userId" => "b"]];
    $ctx->db->chats->failWrite = $step;
    expectRoomStatus(503, fn() => contactChat($ctx));
    if (count($ctx->db->chats->writes) !== $step) {
        throw new \RuntimeException("Unexpected write after failure");
    }
}
echo "PASS contact guards and lookup or write failure\n";

$messagePath = "/activities/chats/room/messages";
$roomRequest = function (int $status, string $suffix, ?array $payload, bool $fail = false, string $query = "?userId=b") use ($messagePath) {
    $path = $messagePath . $suffix;
    $ctx = snapshotContext(["userId" => "b"], $path . $query, $payload);
    messages($ctx->server);
    $ctx->db->chats->failed = $fail;
    expectRoomStatus($status, fn() => readRoom($ctx, $path, $payload === null ? "GET" : "POST"));
    if ($ctx->db->chatMessages->queries || ($status === 400 && $ctx->db->chats->queries)) {
        throw new \RuntimeException("Unexpected message lookup");
    }
};
$roomRequest(400, "", null, false, "");
$roomRequest(404, "/m/send", ["text" => "hello"]);
$roomRequest(400, "/m/edit", ["text" => " "]);
$roomRequest(400, "", ["text" => ""]);
foreach ([[], ["pinned" => "false"], ["pinned" => 1], ["text" => 7], ["emoji" => false]] as $body) {
    $roomRequest(400, "/m/pin", $body);
}
foreach ([true, false, null] as $pinned) {
    $roomRequest(403, "/m/pin", ["pinned" => $pinned]);
}
$ctx = snapshotContext(["userId" => "b"], method: "POST", body: " null ");
messages($ctx->server);
expectRoomStatus(403, fn() => readRoom($ctx, $messagePath . "/m/pin", "POST"));
$roomRequest(403, "", ["text" => "hello"]);
$roomRequest(403, "/m/delete", []);
$roomRequest(404, "", null);
$roomRequest(503, "", null, true);
