<?php
declare(strict_types=1);
namespace MyScoutee;

use MongoDB\Database;
use MongoDB\BSON\ObjectId;
use MongoDB\Operation\FindOneAndUpdate;

function mongoId(string $id): string|ObjectId
{
    return preg_match('/^[0-9a-f]{24}$/iD', $id) ? new ObjectId($id) : $id;
}
function unread(Database $db, string $id, array $opts = []): int
{
    return $db->userNotifications->countDocuments(["recipientUserId" => $id, "readAtIso" => null, "hiddenByBlock" => ['$ne' => true]], $opts);
}
function notificationViews(Database $db, array $rows): array
{
    $ids = array_values(array_unique(array_filter(
        array_map(fn($row) => text($row, "senderUserId"), $rows), fn($id) => $id !== ""
    )));
    $senders = $results = [];
    if ($ids) {
        foreach (
            $db->users->find(
                ["userId" => ['$in' => $ids]],
                ["projection" => ["userId" => 1, "name" => 1, "images" => 1]],
            )
            as $u
        ) {
            $senders[$u["userId"]] = $u;
        }
    }
    foreach ($rows as $r) {
        $id = text($r, "senderUserId");
        $sender = $senders[$id] ?? [];
        $payload = $r["payload"] ?? [];
        $name = text($sender, "name");
        if ($name === "") $name = text($payload, "senderName");
        $avatar = text($payload, "senderAvatarUrl");
        foreach ($sender["images"] ?? [] as $image) {
            if (is_string($image) && trim($image) !== "") {
                $avatar = trim($image);
                break;
            }
        }
        $read = text($r, "readAtIso");
        $results[] = strings($r, "recipientUserId kind category title message actionPath sourceType sourceId") + [
            "id" => (string) $r["_id"],
            "createdAtIso" => text($r, "createdDate"),
            "readAtIso" => $read === "" ? null : $read,
            "senderUserId" => $id === "" ? null : $id,
            "senderName" => $name === "" ? null : $name,
            "senderAvatarUrl" => $avatar === "" ? null : $avatar,
            "payload" => (object) $payload,
            "occurrenceCount" => max(1, $r["occurrenceCount"] ?? 0),
            "revision" => max(1, $r["revision"] ?? 0),
        ];
    }
    return $results;
}
function notificationBucket(string $name): string
{
    return match (strtolower(trim($name))) {
        "", "new" => "new",
        "all" => "all",
        default => reject(400),
    };
}
function notificationWindow(Context $ctx): array
{
    $input = json_decode($ctx->request->rawBody());
    if (json_last_error() !== JSON_ERROR_NONE) reject(400);
    $check = function (mixed $value, array $fields): void {
        if ($value === null) return;
        if (!is_object($value)) reject(400);
        foreach ($fields as $field) {
            if (isset($value->$field) && !is_string($value->$field)) reject(400);
        }
    };
    $check($input, ["bucket", "workspace"]);
    $check($input->loadedTail ?? null, ["id", "createdAtIso"]);
    if (isset($input->limit) && !is_int($input->limit)) reject(400);
    $items = $input->knownItems ?? [];
    if (!is_array($items)) reject(400);
    $window = (array) $input;
    $window["loadedTail"] = (array) ($input->loadedTail ?? null);
    $window["knownItems"] = [];
    foreach ($items as $item) {
        $check($item, ["id"]);
        if (isset($item->revision) && !is_int($item->revision)) reject(400);
        if (trim($item->id ?? "") === "") continue;
        if (count($window["knownItems"]) >= 500) reject(400);
        $window["knownItems"][] = (array) $item;
    }
    return $window;
}
function notificationPage(Database $db, array $user, array $q, bool $sync = false): array
{
    $uid = $user["userId"];
    $bucket = notificationBucket(text($q, "bucket"));
    $workspace = text($q, "workspace");
    $limit = min(50, max(1, integer((string) ($q["limit"] ?? ""), 20)));
    $rows = $db->userNotifications;
    $query = ["hiddenByBlock" => ['$ne' => true], "recipientUserId" => $uid];
    if ($bucket === "new") {
        $query["readAtIso"] = null;
    }
    if ($workspace !== "" && $workspace !== "all") {
        $query["payload.workspaceGroupId"] = $workspace === "main" ? null : $workspace;
    }
    $tail = $sync ? $q["loadedTail"] ?? [] : [];
    $known = $sync ? $q["knownItems"] ?? [] : [];
    $revisions = $cache = [];
    foreach ($known as $item) {
        $revisions[trim($item["id"])] = max(1, $item["revision"] ?? 1);
    }
    if ($revisions) {
        $ids = array_map(fn($id) => mongoId((string) $id), array_keys($revisions));
        $visible = ["recipientUserId" => $uid, "hiddenByBlock" => ['$ne' => true], "_id" => ['$in' => $ids]];
        foreach ($rows->find($visible) as $row) {
            $cache[(string) $row["_id"]] = $row;
        }
    }
    $cursor = $sync ? "" : text($q, "cursor");
    if ($cursor !== "") {
        if (!preg_match('/^[a-zA-Z0-9_-]+=*$/D', $cursor)) reject(400);
        $parts = explode("\n", base64_decode(strtr(rtrim($cursor, "="), "-_", "+/"), true) ?: "");
        if (count($parts) !== 3 || notificationBucket($parts[0]) !== $bucket ||
            chatInstant($parts[1]) === null || trim($parts[2]) === "") {
            reject(400);
        }
        $tail = ["createdAtIso" => $parts[1], "id" => trim($parts[2])];
    }
    $total = $rows->countDocuments($query);
    $unread = $bucket === "new" && !array_key_exists("payload.workspaceGroupId", $query) ? $total : unread($db, $uid);
    $result = [
        "total" => $total,
        "unreadCount" => min(2147483647, $unread),
        "muted" => ($user["notificationPreferences"]["muted"] ?? false) === true,
    ];
    $match = $query;
    $date = text($tail, "createdAtIso");
    $last = text($tail, "id");
    if ($date !== "" && $last !== "") {
        $match['$or'] = [
            ["createdDate" => [$sync ? '$gt' : '$lt' => $date]],
            ["createdDate" => $date, "_id" => [$sync ? '$gte' : '$lt' => mongoId($last)]],
        ];
    }
    $loaded = $rows
        ->find($match, [
            "sort" => ["createdDate" => -1, "_id" => -1],
            "limit" => $sync ? min(500, count($known) + $limit) : $limit + 1,
        ])
        ->toArray();
    if ($sync) {
        $removed = $changed = [];
        $add = function (array $row) use ($revisions, &$changed): void {
            $id = (string) $row["_id"];
            if (($revisions[$id] ?? 0) !== max(1, $row["revision"] ?? 1)) $changed[$id] = $row;
        };
        foreach (array_keys($revisions) as $id) {
            $row = $cache[$id] ?? null;
            $group = text($row["payload"] ?? [], "workspaceGroupId");
            $moved = $workspace !== "" && $workspace !== "all" && $group !== ($workspace === "main" ? "" : $workspace);
            if ($row === null || $moved || ($bucket === "new" && text($row, "readAtIso") !== "")) {
                $removed[] = (string) $id;
            } else {
                $add($row);
            }
        }
        foreach ($loaded as $row) $add($row);
        return $result + ["removedIds" => $removed, "upserts" => notificationViews($db, $changed)];
    }
    $cursor = null;
    if (count($loaded) > $limit) {
        array_pop($loaded);
        $edge = end($loaded);
        $cursor = rtrim(
            strtr(base64_encode(implode("\n", [$bucket, $edge["createdDate"], $edge["_id"]])), "+/", "-_"),
            "=",
        );
    }
    return $result + ["nextCursor" => $cursor, "records" => notificationViews($db, $loaded)];
}
function inbox(Server $app): void
{
    $bind = function (string $method, string $path, callable $handler) use ($app) {
        $app->route($method, $path, function (Context $ctx, ...$args) use ($handler) {
            try {
                $user = identify($ctx);
                if (text($user, "userId") === "") reject(401);
                return $handler($ctx, $user, ...$args);
            } catch (\MongoDB\Driver\Exception\Exception) {
                reject(503);
            }
        });
    };
    $bind("GET", "/notifications", fn(Context $ctx, array $user) => notificationPage($ctx->db, $user, $ctx->query));
    $bind("POST", "/notifications/sync", fn(Context $ctx, array $user) => notificationPage($ctx->db, $user, notificationWindow($ctx), true));
    $bind("POST", "/notifications/{id}/read", function (Context $ctx, array $user, string $id) {
        $uid = $user["userId"];
        $id = trim($id);
        if ($id === "") reject(400);
        $query = ["hiddenByBlock" => ['$ne' => true], "recipientUserId" => $uid, "_id" => mongoId($id)];
        $ts = now();
        $update = [
            [
                '$set' => [
                    "updatedUser" => ['$literal' => $uid],
                    "readAtIso" => $ts,
                    "updatedDate" => $ts,
                    "revision" => ['$add' => [['$ifNull' => ['$revision', 1]], 1]],
                ],
            ],
        ];
        $rows = $ctx->db->userNotifications;
        $r = $rows->findOneAndUpdate($query + ["readAtIso" => null], $update, [
            "returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER,
        ]);
        if ($r) {
            $ctx->db->users->updateOne(["userId" => $uid], ['$inc' => ["activities.notifications" => -1]]);
        } else {
            $r = $rows->findOne($query);
        }
        if (!$r) {
            reject(404);
        }
        $count = min(2147483647, unread($ctx->db, $uid));
        return ["notification" => notificationViews($ctx->db, [$r])[0], "unreadCount" => $count];
    });
    $bind("PUT", "/notifications/preferences", function (Context $ctx, array $user) {
        $uid = $user["userId"];
        $muted = $ctx->body()["muted"] ?? null;
        if (!is_bool($muted)) {
            reject(400);
        }
        $ctx->db->users->updateOne(["userId" => $uid], ['$set' => ["notificationPreferences.muted" => $muted]]);
        return ["muted" => $muted];
    });
}

function hideSender(Database $db, array $opts, string $recipient, string $sender, bool $hidden): void
{
    $filter = ["recipientUserId" => $recipient, "senderUserId" => $sender];
    $update = $hidden ? ['$set' => ["hiddenByBlock" => true]] : ['$unset' => ["hiddenByBlock" => ""]];
    if ($db->userNotifications->updateMany($filter, $update, $opts)->getMatchedCount()) {
        $count = unread($db, $recipient, $opts);
        $db->users->updateOne(["userId" => $recipient], ['$set' => ["activities.notifications" => $count]], $opts);
    }
}
