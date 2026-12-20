<?php
declare(strict_types=1);
namespace MyScoutee;

use MongoDB\Database;
function point(?array $p): ?array
{
    $lat = $p["latitude"] ?? null;
    $lon = $p["longitude"] ?? null;
    return is_numeric($lat) && is_numeric($lon) && abs((float) $lat) <= 90 && abs((float) $lon) <= 180
        ? [(float) $lon, (float) $lat]
        : null;
}
function partitions(Database $db, array $points): array
{
    $regions = [];
    foreach (array_chunk($points, 128) as $batch) {
        $pipeline = [];
        foreach ($batch as $i => $coords) {
            $geometry = ["type" => "Point", "coordinates" => $coords];
            $branch = [
                ['$match' => ["geometry" => ['$geoIntersects' => ['$geometry' => $geometry]]]],
                ['$sort' => ["specificity" => -1]],
                ['$limit' => 1],
                ['$project' => ["_id" => 0, "partitionKey" => 1, "index" => ['$literal' => $i]]],
            ];
            if (!$i) {
                $pipeline = $branch;
            } else {
                $pipeline[] = ['$unionWith' => ["coll" => "countryPartitions", "pipeline" => $branch]];
            }
        }
        foreach ($db->countryPartitions->aggregate($pipeline) as $r) {
            $regions[json_encode($batch[$r["index"]])] = text($r, "partitionKey");
        }
    }
    return $regions;
}
function regionGate(): bool
{
    return strtolower(getenv("AUTH_REGION_SECURITY_ENABLED") ?: "true") !== "false";
}
function location(Server $app): void
{
    $gate = regionGate();
    $app->route("GET", "/auth/eligibility", function (Context $ctx) use ($gate) {
        $q = $ctx->query;
        $coords = $key = $error = null;
        if (($q["latitude"] ?? "") !== "" || ($q["longitude"] ?? "") !== "") {
            $coords = point($q);
            if (!$coords) {
                reject(400);
            }
            if ($gate) {
                $key = partitions($ctx->db, [$coords])[json_encode($coords)] ?? null;
                if (!$key) {
                    $error = message($ctx, "account.login.region.unavailable");
                }
            }
        }
        return [
            "eligible" => !$gate || !!$key,
            "partitionKey" => $key,
            "message" => $error,
            "securityGateEnabled" => $gate,
            "locationRequired" => $gate && !$coords,
        ];
    });
    $app->route("GET", "/auth/demo-users", function (Context $ctx) use ($gate) {
        $db = $ctx->server->demo;
        $role = strtolower(text($ctx->query, "role"));
        $member = !in_array($role, ["admin", "operator"], true);
        $limit = integer($ctx->query["limit"] ?? null, null);
        if ($limit !== null) {
            $limit = min(500, max(1, $limit));
        }
        $fields = "name city initials gender statusText status profileStatus deletedAtIso";
        $projection =
            ["_id" => 0] +
            array_fill_keys(
                explode(
                    " ",
                    $fields . " age images userId operator hostTier locationCoordinates completion profileFormVersion",
                ),
                1,
            );
        $cursor = $db->users->find(
            ["workspaceGroupId" => null],
            [
                "projection" => $projection,
                "sort" => ["name" => 1, "userId" => 1],
                "collation" => ["locale" => "en", "strength" => 2],
            ],
        );
        $users = $points = [];
        foreach ($cursor as $row) {
            $uid = text($row, "userId");
            if (!$uid || text($row, "profileStatus") === "onboarding") {
                continue;
            }
            $admin = str_starts_with($uid, "admin-demo-") || strtolower(text($row, "hostTier")) === "admin";
            $operator = ($row["operator"] ?? false) === true;
            if (
                !match ($role) {
                    "admin" => $admin,
                    "operator" => $operator,
                    default => !$operator && !$admin,
                }
            ) {
                continue;
            }
            $image = "";
            foreach ($row["images"] ?? [] as $v) {
                if ($image = trim($v)) {
                    break;
                }
            }
            $loc = $row["locationCoordinates"] ?? null;
            if (!text($row, "name") && !isset($row["age"]) && !$loc && !$image) {
                continue;
            }
            $coords = point($loc);
            if ($member && $gate && $coords) {
                $points[json_encode($coords)] = $coords;
            }
            $users[] = strings($row, $fields) + [
                "id" => $uid,
                "locationCoordinates" => $loc,
                "avatarUrl" => preg_replace('~/large\.webp$~', "/small.webp", $image),
                "completion" => max(0, $row["completion"] ?? 0),
                "profileFormVersion" => max(0, $row["profileFormVersion"] ?? 0),
            ];
            if (count($users) === $limit) {
                break;
            }
        }
        $regions = partitions($db, array_values($points));
        foreach ($users as &$u) {
            $coords = point($u["locationCoordinates"]);
            $u["locationRequired"] = $member && (!$coords || ($gate && empty($regions[json_encode($coords)])));
        }
        return $users;
    });
}
