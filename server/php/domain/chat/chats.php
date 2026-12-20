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
function bounds(array $q, int $default = 10): array
{
    $size = integer((string) ($q["limit"] ?? ""), $default);
    $offset = filter_var($q["cursor"] ?? 0, FILTER_VALIDATE_INT);
    return [max(0, (int) $offset), min(100, $size > 0 ? $size : $default)];
}
function page(array $items, int $start, int $total): array
{
    $end = $start + count($items);
    return ["items" => $items, "total" => $total, "nextCursor" => $items && $end < $total ? (string) $end : null];
}
function fetchPage(
    Collection $rows,
    array $match,
    array $sort,
    int $offset,
    int $size,
    ?array $projection = null,
): array {
    $opts = ["sort" => $sort, "skip" => $offset, "limit" => $size];
    if ($projection) {
        $opts["projection"] = $projection;
    }
    $items = $rows->find($match, $opts)->toArray();
    $total = count($items) < $size && ($items || !$offset) ? $offset + count($items) : $rows->countDocuments($match);
    return [$items, $total];
}
function requireChat(Database $db, array $u, string $id): array
{
    $copies = $db->chats->find(["id" => $id])->toArray();
    $viewer = null;
    foreach ($copies as $r) {
        if ($r["ownerUserId"] === $u["userId"]) {
            $viewer = $r;
            break;
        }
        if (
            in_array($u["userId"], $r["memberIds"] ?? [], true) ||
            ($u["admin"] &&
                in_array($r["channelType"], ["appSupport", "supportCase"], true) &&
                ($u["workspaceGroupId"] ?? null) === ($r["supportBaseGroupId"] ?? null))
        ) {
            $viewer ??= $r;
        }
    }
    if (!$viewer) {
        reject(404);
    }
    return [$viewer, $copies];
}
function profiles(Database $db, array $ids): array
{
    if (!$ids) {
        return [];
    }
    $query = ["userId" => ['$in' => array_values(array_unique($ids))]];
    $people = [];
    foreach ($db->users->find($query, ["projection" => PROFILE_FIELDS]) as $u) {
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
    return avatar($u) + ["name" => text($u, "name"), "imageUrl" => $u["images"][0] ?? "", "status" => "accepted"];
}
function chatView(array $r, array $people): array
{
    $ids = $r["memberIds"] ?? [];
    $members = [];
    foreach ($ids as $id) {
        if (isset($people[$id])) {
            $members[] = member($people[$id]);
        }
    }
    $view = strings($r, "id avatar title lastMessage lastSenderId");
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
            "supportCase",
        ]
        as $k
    ) {
        $view[$k] = $r[$k] ?? null;
    }
    return $view + [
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
function supportCases(Collection $rows, array $u, array $q, array $dates, array $sort, int $offset, int $size): array
{
    $instants = [];
    foreach ($dates as $op => $value) {
        if (!preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/iD', $value)) {
            continue;
        }
        try {
            $date = new \DateTimeImmutable($value);
            if (!\DateTimeImmutable::getLastErrors()) {
                $instants[$op] = $date->setTimezone(new \DateTimeZone("UTC"))->format("Y-m-d\TH:i:s.v\Z");
            }
        } catch (\DateMalformedStringException) {
            continue;
        }
    }
    if (isset($instants['$gte'], $instants['$lte']) && $instants['$gte'] > $instants['$lte']) {
        return [[], 0];
    }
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
    $result = $rows->aggregate($pipeline)->toArray()[0];
    return [$result["items"], $result["metadata"][0]["total"] ?? 0];
}
function chatList(Database $db, array $u, array $q, bool $simple = false): array
{
    [$offset, $size] = $simple ? [0, 100] : bounds($q);
    $match = ["ownerUserId" => $u["userId"]];
    $context = text($q, "contextFilter");
    if ($context === "contacts") {
        $match["channelType"] = "contact";
    }
    if (in_array($context, ["appSupport", "service"], true)) {
        $match["channelType"] = ['$in' => ["appSupport", "supportCase"]];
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
    [$items, $total] =
        !$simple && $context === "service" && strtolower(text($q, "adminServiceOnly")) === "true"
            ? supportCases($db->chats, $u, $q, $match["dateIso"] ?? [], $sort, $offset, $size)
            : fetchPage($db->chats, $match, $sort, $offset, $size);
    $people = profiles($db, array_merge(...array_column($items, "memberIds")));
    $counts = menu($u);
    return page(array_map(fn($r) => chatView($r, $people), $items), $offset, $total) + [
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

function approvedContactPair(Database $db, array $members): array
{
    usort($members, fn($a, $b) => strcmp(mb_convert_encoding($a, "UTF-16BE"), mb_convert_encoding($b, "UTF-16BE")));
    $pair = intdiv(strlen(mb_convert_encoding($members[0], "UTF-16BE")), 2) . ":" . implode("", $members);
    if (!$db->contactChatAccess->findOne(["_id" => $pair, "status" => "approved"], ["projection" => ["_id" => 1]])) {
        reject(403);
    }
    return $members;
}
function contactChat(Context $ctx): array
{
    $user = identify($ctx);
    $actor = text($user, "accountUserId") ?: $user["userId"];
    $target = text($ctx->body(), "targetUserId");
    if ($target === "" || $target === $actor) {
        reject(400);
    }
    $db = $ctx->db;
    $ids = approvedContactPair($db, [$actor, $target]);
    $users = [];
    $fields = PROFILE_FIELDS + ["workspaceGroupId" => 1, "deletedAtIso" => 1];
    foreach ($db->users->find(["userId" => ['$in' => $ids]], ["projection" => $fields]) as $u) {
        if (text($u, "deletedAtIso") === "" && strtolower(text($u, "profileStatus")) !== "deleted") {
            $users[$u["userId"]] = $u;
        }
    }
    if (
        count($users) !== 2 ||
        ($users[$actor]["workspaceGroupId"] ?? null) !== ($users[$target]["workspaceGroupId"] ?? null)
    ) {
        reject(404);
    }
    $id = "c-contact-" . rtrim(strtr(base64_encode(implode("\n", $ids)), "+/", "-_"), "=");
    $ts = now();
    // Use insert-only values for both owners, including when a chat is reopened.
    foreach ([[$target, $actor], [$actor, $target]] as [$owner, $peer]) {
        $person = $users[$peer];
        $name = text($person, "name");
        $words = preg_split("/\s+/u", $name ?: $peer);
        $avatar =
            text($person, "initials") ?:
            mb_strtoupper(
                count($words) === 1
                    ? mb_substr($words[0], 0, 2)
                    : mb_substr($words[0], 0, 1) . mb_substr(end($words), 0, 1),
            );
        $key = ["_id" => "chat-owner-copy:" . uuid($owner . "|" . $id)];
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
        if ($owner === $actor) {
            $row = $db->chats->findOneAndUpdate($key, $update, [
                "upsert" => true,
                "returnDocument" => \MongoDB\Operation\FindOneAndUpdate::RETURN_DOCUMENT_AFTER,
            ]);
            return chatView($row, $users);
        }
        $db->chats->updateOne($key, $update, ["upsert" => true]);
    }
}
function chats(Server $app): void
{
    $path = "/activities/chats";
    $app->route("POST", $path . "/contact", contactChat(...));
    $app->route("GET", $path, fn(Context $ctx) => chatList($ctx->db, chatActor($ctx), $ctx->query, true)["items"]);
    $app->route("GET", $path . "/page", fn(Context $ctx) => chatList($ctx->db, chatActor($ctx), $ctx->query));
    $app->route("GET", $path . "/by-id/{id}", function (Context $ctx, string $id) {
        [$r] = requireChat($ctx->db, chatActor($ctx), $id);
        return chatView($r, profiles($ctx->db, $r["memberIds"]));
    });
    $app->route("GET", $path . "/{id}/members/page", function (Context $ctx, string $id) {
        [$r] = requireChat($ctx->db, chatActor($ctx), $id);
        [$offset, $size] = bounds($ctx->query);
        if (($ctx->query["pendingOnly"] ?? "") === "true") {
            return page([], $offset, 0);
        }
        [$items, $total] = fetchPage(
            $ctx->db->users,
            ["userId" => ['$in' => $r["memberIds"]]],
            ["userId" => 1],
            $offset,
            $size,
            PROFILE_FIELDS,
        );
        return page(array_map(member(...), $items), $offset, $total);
    });
    $app->route("GET", $path . "/{id}/header-sync", function (Context $ctx, string $id) {
        $user = chatActor($ctx);
        [$r] = requireChat($ctx->db, $user, $id);
        $counts = menu($user);
        $keys = explode(
            " ",
            "revision ownerStatus unread lastMessage lastSenderId dateIso contextStartAtIso contextEndAtIso",
        );
        $out = array_intersect_key(chatView($r, []), array_flip($keys));
        return $out + [
            "changed" => $out["revision"] !== integer($ctx->query["knownRevision"] ?? null, null),
            "chats" => $counts["chats"],
            "chatCounters" => $counts["chat"],
        ];
    });
}
