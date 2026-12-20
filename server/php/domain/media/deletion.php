<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\BSON\UTCDateTime;

function deleteBatch(Database $db, bool $demo, float $now): int
{
    $rows = $db->mediaDeletions;
    $at = new UTCDateTime((int) ($now * 1000));
    $rows->updateMany(
        [
            "baseGroupId" => null,
            "status" => "processing",
            "attempts" => ['$gte' => 3],
            "nextAttemptAt" => ['$lte' => $at],
        ],
        [
            '$set' => ["status" => "failed", "lastError" => "OutcomeUnknown"],
            '$unset' => ["nextAttemptAt" => "", "claim" => ""],
        ],
    );
    $due = [
        "baseGroupId" => null,
        "status" => ['$in' => ["pending", "retry", "processing"]],
        "attempts" => ['$lt' => 3],
        "nextAttemptAt" => ['$lte' => $at],
    ];
    $ids = array_column(
        $rows
            ->find($due, ["projection" => ["_id" => 1], "sort" => ["nextAttemptAt" => 1, "_id" => 1], "limit" => 100])
            ->toArray(),
        "_id",
    );
    if (!$ids) {
        return 0;
    }
    $claim = uuid();
    $due["_id"] = ['$in' => $ids];
    $rows->updateMany($due, [
        '$set' => [
            "claim" => $claim,
            "status" => "processing",
            "nextAttemptAt" => new UTCDateTime((int) ($now * 1000) + 120000),
        ],
        '$inc' => ["attempts" => 1],
    ]);
    $items = $rows->find(["_id" => $due["_id"], "claim" => $claim])->toArray();
    if (!$items) {
        return 0;
    }
    $keys = array_values(array_unique(array_column($items, "key")));
    $failures = [];
    try {
        foreach ($keys as $key) {
            validateKey($key);
        }
        $result = storage()->deleteObjects([
            "Bucket" => objectLocation("")["Bucket"],
            "Delete" => ["Objects" => array_map(fn($key) => ["Key" => $key], $keys), "Quiet" => true],
        ]);
        foreach ($result["Errors"] ?? [] as $error) {
            $failures[$error["Key"]] = $error["Code"] ?? "Unknown";
        }
    } catch (\Throwable) {
        $failures = array_fill_keys($keys, "OutcomeUnknown");
    }
    $ok = [];
    foreach ($items as $row) {
        $code = $failures[$row["key"]] ?? "";
        if (!$code) {
            $ok[] = $row["_id"];
            continue;
        }
        $final =
            $row["attempts"] >= 3 ||
            in_array(
                $code,
                explode(
                    " ",
                    "AccessDenied InvalidAccessKeyId SignatureDoesNotMatch InvalidArgument InvalidRequest InvalidBucketName NoSuchBucket MethodNotAllowed HTTP_400 HTTP_401 HTTP_403 HTTP_404 HTTP_405",
                ),
                true,
            );
        $change = [
            '$set' => ["status" => $final ? "failed" : "retry", "lastError" => $code],
            '$unset' => ["claim" => ""],
        ];
        if ($final) {
            $change['$unset']["nextAttemptAt"] = "";
        } else {
            $change['$set']["nextAttemptAt"] = new UTCDateTime((int) ($now * 1000) + 60000);
        }
        $rows->updateOne(["_id" => $row["_id"], "claim" => $claim], $change);
    }
    if ($ok) {
        $rows->deleteMany(["_id" => ['$in' => $ok], "claim" => $claim]);
    }
    return count($ok);
}
