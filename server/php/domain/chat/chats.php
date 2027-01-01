<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\Collection;

const PROFILE_FIELDS = [
    "_id" => 0,
    "userId" => 1,
    "name" => 1,
    "initials" => 1,
    "gender" => 1,
    "images" => 1,
    "status" => 1,
    "profileStatus" => 1,
];
function chatPageFlags(array $q): array
{
    $flag = static fn($raw) => match ($raw) {
        "", "0", "f", "F", "false", "False", "FALSE" => false,
        "1", "t", "T", "true", "True", "TRUE" => true,
        default => reject(400),
    };
    return [$flag($q["adminServiceOnly"] ?? ""), $flag($q["pendingOnly"] ?? "")];
}
function knownChatRevision(mixed $raw): ?int
{
    if ($raw === null || $raw === "") return null;
    if (!is_string($raw) || !preg_match('/^([+-]?)0*([0-9]{1,19})$/D', $raw, $digits)) reject(400);
    $revision = filter_var($digits[1] . $digits[2], FILTER_VALIDATE_INT);
    if ($revision === false) reject(400);
    return $revision;
}
function bounds(array $q, int $default = 10): array
{
    $size = integer((string) ($q["limit"] ?? ""), $default);
    $raw = text($q, "cursor");
    $offset = preg_match('/^\+?\d+$/D', $raw) && (int) $raw <= 2147483647 ? (int) $raw : 0;
    return [$offset, min(100, $size > 0 ? $size : $default)];
}
function page(array $items, int $start, int $total): array
{
    $end = $start + count($items);
    return ["items" => $items, "total" => min($total, 2147483647), "nextCursor" => $items && $end < $total ? (string) $end : null];
}
function chatCursor(string $raw): array
{
    if (!str_starts_with($raw, "{")) {
        return [];
    }
    $anchor = json_decode($raw, true);
    if (!is_string($anchor["id"] ?? null) || $anchor["id"] === "" || (isset($anchor["at"]) && !is_string($anchor["at"]))) {
        return [];
    }
    $n = $anchor["unread"] ?? null;
    return $n === null || (is_int($n) && $n >= -2147483648 && $n <= 2147483647) ? $anchor : [];
}

function chatAfter(array $sort, array $anchor): array
{
    if (!$anchor) {
        return [];
    }
    $id = $anchor["id"];
    if (isset($sort["userId"])) {
        return ["userId" => ['$gt' => $id]];
    }
    $at = $anchor["at"] ?? "";
    if ($at === "") {
        return [];
    }
    $key = array_key_first($sort);
    $op = $sort[$key] === 1 ? '$gt' : '$lt';
    if ($key !== "unread") {
        $tie = $key === "sentAtIso" ? '$lt' : '$gt';
        return ['$or' => [[$key => [$op => $at]], [$key => $at, "id" => [$tie => $id]]]];
    }
    $n = $anchor["unread"] ?? null;
    $rows = [["unread" => $n, "dateIso" => ['$lt' => $at]], ["unread" => $n, "dateIso" => $at, "id" => ['$gt' => $id]]];
    if ($n !== null) {
        $rows[] = ["unread" => [$op => $n]];
        if ($op === '$lt') {
            $rows[] = ["unread" => null];
        }
    } elseif ($op === '$gt') {
        $rows[] = ["unread" => ['$ne' => null]];
    }
    return ['$or' => $rows];
}

function fetchPage(
    Collection $rows,
    array $match,
    array $sort,
    int $offset,
    int $size,
    array $anchor,
    ?array $projection = null,
): array {
    $after = chatAfter($sort, $anchor);
    $opts = ["sort" => $sort, "skip" => $offset, "limit" => $after ? $size + 1 : $size];
    if ($projection) {
        $opts["projection"] = $projection;
    }
    $items = $rows->find($after ? ['$and' => [$match, $after]] : $match, $opts)->toArray();
    $partial = !$after && count($items) < $size && ($items || !$offset);
    $total = $partial ? $offset + count($items) : $rows->countDocuments($match);
    $more = $after ? count($items) > $size : $items && $offset + count($items) < $total;
    if (count($items) > $size) {
        array_pop($items);
    }
    $cursor = null;
    if ($more) {
        $last = end($items);
        $next = ["id" => isset($sort["userId"]) ? $last["userId"] : $last["id"]];
        if (!isset($sort["userId"])) {
            $date = isset($sort["sentAtIso"]) ? "sentAtIso" : "dateIso";
            if ($date === "dateIso" && empty($last[$date])) {
                return [$items, $total, $after ? null : (string) ($offset + count($items))];
            }
            if (!empty($last[$date])) {
                $next["at"] = $last[$date];
            }
            if ($date === "dateIso" && isset($last["unread"])) {
                $next["unread"] = $last["unread"];
            }
        }
        $cursor = json_encode($next, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }
    return [$items, $total, $cursor];
}
function isSupportCaseChat(array $row): bool
{
    return strtolower(text($row, "channelType")) === "supportcase" || isset($row["supportCase"])
        || str_starts_with(text($row, "id"), "c-support-admin-");
}

function supportCaseView(array $row): ?array
{
    if (!isSupportCaseChat($row)) {
        return null;
    }
    $record = is_array($row["supportCase"] ?? null) ? $row["supportCase"] : [];
    $status = strtolower(text($record, "status"));
    $assignee = $record["assignee"] ?? null;
    return [
        "status" => in_array($status, ["warned", "picked", "solved", "blocked"], true) ? $status : "pending",
        "assignee" => is_array($assignee) && text($assignee, "userId") !== ""
            ? strings($assignee, "userId name initials") : null,
        "updatedAtIso" => text($record, "updatedAtIso"),
    ];
}

function canViewChatCopy(array $row, array $user): bool
{
    if ((isSupportCaseChat($row) && (!empty($user["admin"]) || isChatAdmin($user)))
        || (text($row, "channelType") === "appSupport" && !empty($user["admin"]))) {
        return text($user, "workspaceGroupId") === text($row, "supportBaseGroupId");
    }
    return in_array($user["userId"], profileStrings($row["memberIds"] ?? null), true);
}

function requireChat(Database $db, array $u, string $id, bool $history = false, int $missingStatus = 404): array
{
    $id = trim($id);
    if ($id === "") {
        reject($missingStatus);
    }
    $parent = text($u, "accountUserId");
    if ($parent !== "" && $parent !== ($u["userId"] ?? "")) {
        $room = $db->chats->findOne(["ownerUserId" => $parent, "id" => $id, "channelType" => "contact"]);
        if (($room["channelType"] ?? "") === "contact") {
            $u = $db->users->findOne(["userId" => $parent]);
            if (($u["userId"] ?? "") !== $parent) {
                reject(401);
            }
        }
    }
    if (text($u, "userId") === "") {
        reject(401);
    }
    $copies = $db->chats->find(["id" => $id, "archivedAtIso" => null])->toArray();
    $viewer = null;
    foreach ($copies as $r) {
        if ($r["ownerUserId"] === $u["userId"]) {
            $viewer = $r;
            break;
        }
        if (canViewChatCopy($r, $u)) {
            $viewer ??= $r;
        }
    }
    if (!$viewer && $history) {
        $archived = $db->chats->findOne(["id" => $id, "ownerUserId" => $u["userId"], "archivedAtIso" => ['$ne' => null]]);
        if ($archived && text($archived, "ownerUserId") === $u["userId"]
            && chatInstant(text($archived, "archivedAtIso")) !== null) {
            $archived["memberIds"] = [];
            return [$archived, [], null, $u];
        }
    }
    if (!$viewer) {
        reject($missingStatus);
    }
    $peers = null;
    $ids = $viewer["memberIds"] ?? [];
    if (($viewer["channelType"] ?? "") === "contact" && empty($viewer["contactGroup"]) && count($ids) === 2) {
        try {
            $peers = profiles($db, $ids, ACCESS_FIELDS);
        } catch (\MongoDB\Driver\Exception\Exception) {
            reject(503);
        }
        [$a, $b] = $ids;
        if (in_array($b, blockedIds($peers[$a] ?? []), true) || in_array($a, blockedIds($peers[$b] ?? []), true)) {
            reject($missingStatus);
        }
    }
    return [$viewer, $copies, $peers, $u];
}
function profiles(Database $db, array $ids, array $fields = PROFILE_FIELDS): array
{
    if (!$ids) {
        return [];
    }
    $query = ["userId" => ['$in' => array_values(array_unique($ids))]];
    $people = [];
    foreach ($db->users->find($query, ["projection" => $fields]) as $u) {
        $people[$u["userId"]] = $u;
    }
    return $people;
}
function avatar(array $user): array
{
    return ["id" => $user["userId"]] + strings($user, "initials gender");
}
function member(array $u): array
{
    $id = text($u, "userId");
    $name = text($u, "name");
    if ($name === "") {
        $name = $id;
    }
    $initials = text($u, "initials");
    if ($initials === "") {
        foreach (array_slice(preg_split("/\s+/u", $name), 0, 2) as $word) {
            $initials .= mb_strtoupper(mb_substr($word, 0, 1));
        }
    }
    return compact("id", "name", "initials") + [
        "gender" => strtolower(text($u, "gender")) === "woman" ? "woman" : "man",
        "imageUrl" => profileStrings($u["images"] ?? null)[0] ?? null,
        "status" => "accepted",
    ];
}
function roomProfiles(array $row): array
{
    $ids = profileStrings($row["memberIds"] ?? null);
    foreach (["lastSenderId", "lastSubjectUserId"] as $key) {
        $uid = text($row, $key);
        if ($uid !== "") {
            $ids[] = $uid;
        }
    }
    return $ids;
}
function chatVisibility(array $people, array $viewer, array $room): array
{
    $excluded = array_fill_keys(blockedIds($viewer), true);
    $hidden = fn(string $id) => isset($excluded[$id]) || in_array($viewer["userId"], blockedIds($people[$id] ?? []), true);
    $all = profileStrings($room["memberIds"] ?? null);
    $shared = fn(string $id) => in_array($id, $all, true) && in_array($viewer["userId"], $all, true);
    $notice = static function (string $action, string $subject) use ($people, $shared, $hidden): string {
        if ($subject === "") {
            return $action;
        }
        $person = $people[$subject] ?? null;
        $name = text($person, "name");
        if ($name === "" || strtolower(text($person, "status")) === "d" ||
            strtolower(text($person, "profileStatus")) === "deleted" || (!$shared($subject) && $hidden($subject))) {
            $name = "A member";
        }
        return $name . " " . $action;
    };
    return [$all, $hidden, $shared, $notice];
}

function chatView(array $r, array $people, array $viewer, bool $extended = false): array
{
    [$all, $hidden, , $notice] = chatVisibility($people, $viewer, $r);
    $ids = $members = [];
    foreach ($all as $id) {
        if ($hidden($id)) {
            continue;
        }
        $ids[] = $id;
        if (isset($people[$id])) {
            $members[] = member($people[$id]);
        }
    }
    $view = strings($r, "id avatar title lastMessage lastSenderId");
    $view["lastMessage"] = $notice($view["lastMessage"], text($r, "lastSubjectUserId"));
    if ($hidden($view["lastSenderId"])) {
        $view["lastSenderId"] = "";
    }
    if (($r["channelType"] ?? "") === "contact" && count($ids) !== count($all)) {
        $view["title"] = $view["avatar"] = "";
    }
    if ($r["contactGroup"] ?? false) {
        $view["contactGroup"] = true;
    }
    $inviter = text($r, "invitedByUserId");
    if ($inviter !== "" && $viewer["userId"] === $r["ownerUserId"] && $inviter !== $viewer["userId"] && in_array($inviter, $ids, true)) {
        $view["invitedByUserId"] = $inviter;
    }
    if ($extended) {
        $view += strings($r, "eventId subEventId groupId") + [
            "caseOfferId" => $r["caseOfferId"] ?? null, "metrics" => null, "navigationContext" => null,
        ];
    }
    foreach (
        [
            "dateIso",
            "contextStartAtIso",
            "contextEndAtIso",
            "channelType",
            "ownerId",
            "ownerStatus",
            "distanceKm",
            "distanceMetersExact",
        ]
        as $k
    ) {
        $view[$k] = $r[$k] ?? null;
    }
    return $view + [
        "supportCase" => supportCaseView($r),
        "memberIds" => $ids,
        "members" => $members,
        "unread" => max(0, $r["unread"] ?? 0),
        "revision" => max(1, $r["revision"] ?? 0),
    ];
}
function isChatAdmin(array $u): bool
{
    return strtolower(text($u, "hostTier")) === "admin" ||
        strtolower(text($u, "statusText")) === "admin workspace" ||
        in_array($u["userId"], ["admin-demo-ava", "admin-demo-noel"], true);
}
function chatInstant(string $value, bool $requireZone = true): ?string
{
    if (!preg_match('/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?)?)?$/D', $value, $parts)
        || ($requireZone && !isset($parts[2]))) {
        return null;
    }
    try {
        $utc = new \DateTimeZone("UTC");
        $date = new \DateTimeImmutable($value, $utc);
        if (\DateTimeImmutable::getLastErrors()) {
            return null;
        }
        // Keep all nine digits even though DateTimeImmutable stores only microseconds.
        $iso = $date->setTimezone($utc)->format("Y-m-d\TH:i:s.") . str_pad($parts[1] ?? "", 9, "0");
        return !isset($parts[2]) && substr($iso, 0, 23) === "1970-01-01T00:00:00.000" ? null : $iso;
    } catch (\DateMalformedStringException) {
        return null;
    }
}

function pageInstants(array $dates): array
{
    $instants = [];
    foreach ($dates as $op => $value) {
        $iso = chatInstant($value, false);
        if ($iso !== null) {
            $instants[$op] = substr($iso, 0, 23) . "Z";
        }
    }
    return $instants;
}
function supportCases(Collection $rows, array $u, array $q, array $instants, array $sort, int $offset, int $size): array
{
    if (!isChatAdmin($u)) {
        reject(403);
    }
    $match = [
        "channelType" => ['$in' => ["appSupport", "supportCase"]],
        "supportBaseGroupId" => $u["workspaceGroupId"] ?? null,
        "supportCase.status" => ['$exists' => true],
        "id" => ['$type' => "string", '$ne' => ""],
    ];
    // Choose the viewer's copy before filtering on its status and date.
    $pipeline = [
        ['$match' => $match],
        ['$addFields' => ["_viewer" => ['$eq' => ['$ownerUserId', ['$literal' => $u["userId"]]]]]],
        ['$sort' => ["_viewer" => -1, "dateIso" => -1, "_id" => 1]],
        ['$group' => ["_id" => '$id', "selected" => ['$first' => '$$ROOT']]],
        ['$replaceRoot' => ["newRoot" => '$selected']],
    ];
    $selected = [];
    foreach ($instants as $op => $iso) {
        $selected["dateIso"][$op] = str_replace(".000Z", "Z", $iso);
    }
    $status = strtolower(text($q, "supportCaseFilter"));
    if (in_array($status, ["pending", "warned", "picked", "solved", "blocked"], true)) {
        $selected["supportCase.status"] = $status;
    }
    if ($selected) {
        $pipeline[] = ['$match' => $selected];
    }
    $pipeline[] = [
        '$facet' => [
            "metadata" => [['$count' => "total"]],
            "items" => [['$sort' => $sort], ['$skip' => $offset], ['$limit' => $size]],
        ],
    ];
    $result = $rows->aggregate($pipeline)->toArray()[0] ?? [];
    return [$result["items"] ?? [], $result["metadata"][0]["total"] ?? 0];
}
function chatList(Database $db, array $u, array $q, bool $simple = false): array
{
    if ($simple) {
        $q = ["limit" => "100"];
    }
    [$admin] = chatPageFlags($q);
    [$offset, $size] = bounds($q);
    $match = ["ownerUserId" => text($u, "userId"), "archivedAtIso" => null];
    $context = text($q, "contextFilter");
    $channels = [];
    foreach (explode(",", $context) as $key) {
        if ($key === "contacts") {
            $channels[] = "contact";
        } elseif ($key === "appSupport" || $key === "service") {
            array_push($channels, "appSupport", "supportCase");
        }
    }
    if ($channels) {
        $match["channelType"] = count($channels) === 1 ? $channels[0] : ['$in' => $channels];
    }
    if ($start = text($q, "rangeStartIso")) {
        $match["dateIso"]['$gte'] = $start;
    }
    if ($end = text($q, "rangeEndIso")) {
        $match["dateIso"]['$lte'] = $end;
    }
    $dir = strtolower(text($q, "sortDirection")) === "asc" ? 1 : -1;
    $sort =
        strtolower(text($q, "sort")) === "relevance" || strtolower(text($q, "secondaryFilter")) === "relevant"
            ? ["unread" => $dir, "dateIso" => -1, "id" => 1]
            : ["dateIso" => $dir, "id" => 1];
    $counts = menu($u);
    $instants = pageInstants($match["dateIso"] ?? []);
    if ($match["ownerUserId"] === "" || (count($instants) === 2 && !in_array("1970-01-01T00:00:00.000Z", $instants, true)
        && $instants['$gte'] > $instants['$lte'])) {
        return page([], $offset, 0) + ["chats" => $counts["chats"], "chatCounters" => $counts["chat"]];
    }
    if ($context === "service" && $admin) {
        [$items, $total] = supportCases($db->chats, $u, $q, $instants, $sort, $offset, $size);
        $cursor = page($items, $offset, $total)["nextCursor"];
    } else {
        $anchor = chatCursor(text($q, "cursor"));
        [$items, $total, $cursor] = fetchPage($db->chats, $match, $sort, $offset, $size, $anchor);
    }
    $people = profiles($db, array_merge(...array_map(roomProfiles(...), $items)), ACCESS_FIELDS);
    return [
        "items" => array_map(fn($r) => chatView($r, $people, $u), $items),
        "total" => min($total, 2147483647),
        "nextCursor" => $cursor,
        "chats" => $counts["chats"],
        "chatCounters" => $counts["chat"],
    ];
}
function chatActor(Context $ctx): array
{
    $user = identify($ctx);
    if (!isset($ctx->query["userId"])) {
        reject(400);
    }
    return $user;
}

function contactPair(array $members): array
{
    usort($members, fn($a, $b) => strcmp(mb_convert_encoding($a, "UTF-16BE"), mb_convert_encoding($b, "UTF-16BE")));
    $pair = intdiv(strlen(mb_convert_encoding($members[0], "UTF-16BE")), 2) . ":" . implode("", $members);
    return [$members, $pair];
}

function approvedContactPair(Database $db, array $members): array
{
    [$members, $pair] = contactPair($members);
    $permission = $db->chatAccess->findOne(["_id" => $pair, "status" => "approved"], ["projection" => ["version" => 1]]);
    if (!$permission) {
        reject(403);
    }
    return [$members, $permission["version"] ?? null];
}

function directChat(Database $db, string $actor, string $target): ?array
{
    $ids = [$actor, $target];
    $rows = $db->chats->find([
        "channelType" => "contact", "contactGroup" => ['$ne' => true], "archivedAtIso" => null,
        "ownerUserId" => ['$in' => $ids], "memberIds" => ['$all' => $ids, '$size' => 2],
    ]);
    $mine = $other = [];
    foreach ($rows as $row) {
        if ($row["ownerUserId"] === $actor) {
            $mine[$row["id"]] = $row;
        } else {
            $other[$row["id"]] = true;
        }
    }
    foreach ($mine as $id => $row) {
        if (isset($other[$id])) {
            return $row;
        }
    }
    return null;
}

function requestRoomId(array $ids, ?int $version, bool $pending = false): string
{
    $id = "c-contact-" . rtrim(strtr(base64_encode(implode("\n", $ids)), "+/", "-_"), "=");
    return $version === null ? $id : $id . "." . ($version + (int) $pending);
}

function contactChat(Context $ctx): array
{
    $user = identify($ctx);
    $actor = text($user, "accountUserId") ?: text($user, "userId");
    if ($actor === "") {
        reject(401);
    }
    $target = text($ctx->body(), "targetUserId");
    if ($target === "" || $target === $actor) {
        reject(400);
    }
    try {
        return openContactChat($ctx->db, $actor, $target);
    } catch (\MongoDB\Driver\Exception\Exception) {
        reject(503);
    }
}

function chatInitials(array $person, string $name): string
{
    $initials = text($person, "initials");
    if ($initials !== "") return $initials;
    $words = preg_split("/\s+/u", $name, -1, PREG_SPLIT_NO_EMPTY);
    if (!$words) return "CH";
    return mb_strtoupper(count($words) === 1
        ? mb_substr($words[0], 0, 2)
        : mb_substr($words[0], 0, 1) . mb_substr(end($words), 0, 1));
}

function openContactChat(Database $db, string $actor, string $target): array
{
    [$ids, $version] = approvedContactPair($db, [$actor, $target]);
    $users = profiles($db, $ids, ACCESS_FIELDS);
    if (!availablePeer($users[$actor] ?? null, $users[$target] ?? null) || !availablePeer($users[$target], $users[$actor])) {
        reject(404);
    }
    $current = directChat($db, $actor, $target);
    if ($current) {
        return chatById($db, ["userId" => $actor], $current["id"]);
    }
    $id = requestRoomId($ids, $version);
    $ts = now();
    // Use insert-only values for both owners, including when a chat is reopened.
    foreach ($ids as $index => $owner) {
        $peer = $ids[1 - $index];
        $person = $users[$peer];
        $name = text($person, "name");
        $avatar = chatInitials($person, $name !== "" ? $name : $peer);
        $key = chatOwnerKey($owner, $id);
        $update = [
            '$setOnInsert' => [
                "id" => $id,
                "ownerUserId" => $owner,
                "channelType" => "contact",
                "memberIds" => $ids,
                "title" => $name,
                "avatar" => $avatar,
                "lastMessage" => "",
                "lastSenderId" => "",
                "unread" => 0,
                "revision" => 1,
                "dateIso" => $ts,
            ],
        ];
        $db->chats->updateOne($key, $update, ["upsert" => true]);
    }
    return chatById($db, ["userId" => $actor], $id);
}

function chatById(Database $db, array $user, string $id): array
{
    [$row, , $peers, $user] = requireChat($db, $user, $id);
    return chatView($row, $peers ?? profiles($db, roomProfiles($row), ACCESS_FIELDS), $user);
}

function chatReadRoute(Server $app, string $route, callable $handler): void
{
    $app->route("GET", $route, static function (Context $ctx, ...$args) use ($handler) {
        try {
            return $handler($ctx, ...$args);
        } catch (\MongoDB\Driver\Exception\Exception) {
            reject(503);
        }
    });
}

function chats(Server $app): void
{
    $app->route("GET", "/navigator/chat-access", accessSnapshot(...));
    $app->route("PUT", "/navigator/chat-access/{userId}", accessSnapshot(...));
    $app->route("GET", "/navigator/contacts/blocked", blockedPage(...));
    $path = "/activities/chats";
    $app->route("POST", $path . "/{id}/leave", leaveChat(...));
    $app->route("POST", $path . "/contact", contactChat(...));
    chatReadRoute($app, $path, fn(Context $ctx) => chatList($ctx->db, chatActor($ctx), $ctx->query, true)["items"]);
    chatReadRoute($app, $path . "/page", fn(Context $ctx) => chatList($ctx->db, chatActor($ctx), $ctx->query));
    chatReadRoute($app, $path . "/by-id/{id}", function (Context $ctx, string $id) {
        return chatById($ctx->db, chatActor($ctx), $id);
    });
    chatReadRoute($app, $path . "/{id}/members/page", function (Context $ctx, string $id) {
        $owner = chatActor($ctx);
        [, $pending] = chatPageFlags($ctx->query);
        [$offset, $size] = bounds($ctx->query);
        [$r, , , $user] = requireChat($ctx->db, $owner, $id);
        $ids = array_values(array_unique(profileStrings($r["memberIds"] ?? null)));
        if (!$ids || $pending) {
            return page([], $offset, 0);
        }
        [$items, $total, $cursor] = fetchPage(
            $ctx->db->users,
            ["userId" => ['$in' => $ids, '$nin' => blockedIds($user)], "blockedUserIds" => ['$ne' => $user["userId"]]],
            ["userId" => 1],
            $offset,
            $size,
            chatCursor(text($ctx->query, "cursor")),
            PROFILE_FIELDS,
        );
        return ["items" => array_map(member(...), $items), "total" => min($total, 2147483647), "nextCursor" => $cursor];
    });
    chatReadRoute($app, $path . "/{id}/header-sync", function (Context $ctx, string $id) {
        $owner = chatActor($ctx);
        $known = knownChatRevision($ctx->query["knownRevision"] ?? null);
        if (trim($id) === "") {
            reject(400);
        }
        [$r, , $peers, $user] = requireChat($ctx->db, $owner, $id);
        if ($r["ownerUserId"] !== $user["userId"]) {
            reject(404);
        }
        $counts = menu($user);
        $keys = explode(
            " ",
            "revision ownerStatus unread lastMessage lastSenderId dateIso contextStartAtIso contextEndAtIso",
        );
        $subject = text($r, "lastSubjectUserId");
        $subjects = $peers ?? ($subject !== "" ? profiles($ctx->db, [$subject], ACCESS_FIELDS) : []);
        $out = array_intersect_key(chatView($r, $subjects, $user), array_flip($keys));
        $sender = text($r, "lastSenderId");
        if ($sender === "") {
            $out["lastSenderId"] = null;
        } elseif ($peers === null && $sender !== $user["userId"]) {
            $match = ["userId" => $sender, "blockedUserIds" => ['$ne' => $user["userId"]]];
            if (in_array($sender, blockedIds($user), true) ||
                !$ctx->db->users->findOne($match, ["projection" => ["_id" => 1]])) {
                $out["lastSenderId"] = null;
            }
        }
        return $out + [
            "changed" => $out["revision"] !== $known,
            "chats" => $counts["chats"],
            "chatCounters" => $counts["chat"],
        ];
    });
}
