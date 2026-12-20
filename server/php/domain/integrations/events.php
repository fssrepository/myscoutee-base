<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\BSON\UTCDateTime;

final class Events
{
    private const QUEUE = ["protocol" => "mcp-events", "status" => ['$in' => ["PENDING", "RETRY", "SENDING"]]];
    private static function resource(string $name): array
    {
        static $data = [];
        return $data[$name] ??= json_decode(
            file_get_contents(dirname(__DIR__, 3) . "/resources/integrations/$name.json"),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }
    private static function error(string $key, string $reason): array
    {
        [$code, $message] = self::resource("event-errors")[$key];
        return [
            "error" => [
                "code" => $code,
                "message" => $message,
                "data" => [$code === -32013 ? "limit" : "reason" => $reason],
            ],
        ];
    }
    public static function full(Database $db, string $uid, int $extra = 0): bool
    {
        foreach ([[10000, []], [1000, ["ownerUserId" => $uid]]] as [$limit, $where]) {
            if (
                $db->integrationWebhookDeliveries->countDocuments(self::QUEUE + $where, ["limit" => $limit]) + $extra >=
                $limit
            ) {
                return true;
            }
        }
        return false;
    }
    private static function allowed(Database $db, array $sub): bool
    {
        [, $origin] = endpoint($db);
        $grant = $db->mcpAuthorizations->findOne([
            "_id" => $sub["grantId"],
            "ownerUserId" => $sub["ownerUserId"],
            "tokenId" => $sub["tokenId"],
            "clientId" => $sub["clientId"],
            "kind" => "grant",
            "resource" => $origin . "/mcp/private",
            "revoked" => ['$ne' => true],
            "expiresAt" => ['$gt' => epoch()],
        ]);
        if (!connectionToken($db, $grant)) {
            return false;
        }
        $user = $db->users->findOne(["userId" => $sub["ownerUserId"]]);
        return $user &&
            active($user) &&
            !empty($user["operator"]) &&
            empty($user["workspaceGroupId"]) &&
            mode($user, $sub["tokenId"], true) === "full";
    }
    public static function handle(Context $ctx, array $user, string $access, ?array $grant): array
    {
        if (!$grant) {
            reject(403);
        }
        $db = $ctx->db;
        $catalog = self::resource("operator.attention");
        $can = $access === "full" && !empty($user["operator"]);
        if ($ctx->request->method() === "GET") {
            return ["result" => ["events" => $can ? [$catalog] : []]];
        }
        $add = str_ends_with($ctx->request->path(), "/subscribe");
        if ($add && $access !== "full") {
            return self::error("denied", "access_denied");
        }
        if (strlen($ctx->request->rawBody()) > 65536) {
            reject(400);
        }
        $q = $ctx->body();
        $d = $q["delivery"] ?? null;
        $args = $q["arguments"] ?? null;
        if (
            ($q["name"] ?? "") !== $catalog["name"] ||
            !is_array($d) ||
            ($d["mode"] ?? "") !== "webhook" ||
            !is_array($args) ||
            count($args) !== 1 ||
            text($args, "resourceId") === "" ||
            text($args, "resourceId") !== $args["resourceId"] ||
            strlen(iconv("UTF-8", "UTF-16LE", $args["resourceId"])) > 400
        ) {
            return self::error("invalid", "invalid_arguments");
        }
        $url = $d["url"] ?? "";
        if (!is_string($url) || !Callback::address($url)) {
            return self::error("invalid", "invalid_callback_url");
        }
        $secret = $d["secret"] ?? "";
        if ($add) {
            try {
                Callback::key($secret);
            } catch (\Throwable) {
                return self::error("invalid", "invalid_signing_secret");
            }
        }
        if (isset($q["cursor"])) {
            return self::error("invalid", "replay_not_supported");
        }
        $uid = $user["userId"];
        $identity = [$uid, $grant["tokenId"], $grant["clientId"], $url, $q["name"], $args["resourceId"]];
        $sid =
            "sub_" .
            digest(
                implode(
                    "",
                    array_map(fn($s) => intdiv(strlen(iconv("UTF-8", "UTF-16LE", $s)), 2) . ":" . $s, $identity),
                ),
            );
        $rows = $db->mcpEventSubscriptions;
        $old = $rows->findOne(["_id" => $sid]);
        $where = ["_id" => $sid, "version" => $old["version"] ?? null];
        if (!$add) {
            if ($old) {
                $fields = ["enabled" => false, "generation" => uuid(), "deleteAfter" => epoch(604800)];
                if (
                    !$rows
                        ->updateOne($where, [
                            '$set' => $fields,
                            '$inc' => ["version" => 1],
                            '$unset' => ["secret" => "", "previousSecret" => "", "verifiedUntil" => ""],
                        ])
                        ->getMatchedCount()
                ) {
                    return self::error("conflict", "conflict");
                }
            }
            return ["result" => new \stdClass()];
        }
        if (!$can || $args["resourceId"] !== "node") {
            return self::error("denied", "access_denied");
        }
        if (self::full($db, $uid)) {
            return self::error("queue", "pending_deliveries");
        }
        $ttl = $q["ttlMs"] ?? 86400000;
        if (!is_int($ttl) || $ttl < 1) {
            return self::error("invalid", "invalid_ttl");
        }
        $live = !empty($old["enabled"]) && $old["expiresAt"] > epoch();
        $limited = fn() => !$live &&
            $rows->countDocuments(
                ["ownerUserId" => $uid, "enabled" => true, "expiresAt" => ['$gt' => epoch()]],
                ["limit" => 100],
            ) >= 100;
        if ($limited()) {
            return self::error("limit", "subscriptions");
        }
        $filter = [
            "ownerUserId" => $uid,
            "tokenId" => $grant["tokenId"],
            "clientId" => $grant["clientId"],
            "callbackUrl" => $url,
            "secretHash" => digest($secret),
            "enabled" => true,
        ];
        $row = $filter + [
            "_id" => $sid,
            "grantId" => $grant["_id"],
            "name" => $catalog["name"],
            "resourceId" => "node",
            "truncated" => false,
            "secret" => seal("mcp-events/" . $sid, $secret),
            "version" => ($old["version"] ?? -1) + 1,
        ];
        $cached = $rows->findOne($filter + ["verifiedUntil" => ['$gt' => epoch()]]);
        if ($cached) {
            $row["verifiedUntil"] = $cached["verifiedUntil"];
        } else {
            $gate = "mcp:verify:" . time();
            if ($ctx->server->redis->incr($gate) > 4) {
                return self::error("throttle", "callback_rate");
            }
            $ctx->server->redis->expire($gate, 2);
            $challenge = uuid() . uuid();
            try {
                [$code, $body] = Callback::send(
                    $url,
                    $sid,
                    "msg_verification_" . uuid(),
                    [$secret],
                    json_encode(["type" => "verification", "challenge" => $challenge], JSON_THROW_ON_ERROR),
                );
                if (
                    $code < 200 ||
                    $code >= 300 ||
                    !hash_equals($challenge, json_decode($body, true, flags: JSON_THROW_ON_ERROR)["challenge"] ?? "")
                ) {
                    return self::error("callback", "challenge_failed");
                }
            } catch (\Throwable) {
                return self::error("callback", "challenge_failed");
            }
            $row["verifiedUntil"] = epoch(300);
        }
        if (!self::allowed($db, $row)) {
            return self::error("denied", "access_denied");
        }
        if ($limited()) {
            return self::error("limit", "subscriptions");
        }
        $row["generation"] = $live && $old["grantId"] === $grant["_id"] ? $old["generation"] : uuid();
        if (!empty($old["secret"]) && $old["secretHash"] !== $row["secretHash"]) {
            $row += ["previousSecret" => $old["secret"], "previousSecretUntil" => epoch(120)];
        } elseif (!empty($old["previousSecret"]) && $old["previousSecretUntil"] > epoch()) {
            $row += ["previousSecret" => $old["previousSecret"], "previousSecretUntil" => $old["previousSecretUntil"]];
        }
        $end = (int) (microtime(true) * 1000) + min($ttl, 86400000);
        $row["expiresAt"] = new UTCDateTime($end);
        $row["deleteAfter"] = new UTCDateTime($end + 604800000);
        try {
            if ($old) {
                if (!$rows->replaceOne($where, $row)->getMatchedCount()) {
                    return self::error("conflict", "conflict");
                }
            } else {
                $rows->insertOne($row);
            }
        } catch (\MongoDB\Driver\Exception\BulkWriteException $error) {
            if ($error->getCode() === 11000) {
                return self::error("conflict", "conflict");
            }
            throw $error;
        }
        return [
            "result" => [
                "id" => $sid,
                "refreshBefore" => $row["expiresAt"]->toDateTime()->format("Y-m-d\TH:i:s.v\Z"),
                "cursor" => null,
                "truncated" => !empty($old["truncated"]),
            ],
        ];
    }
    public static function enqueue(Database $db, array $user, string $key): void
    {
        $uid = $user["userId"];
        $name = "operator.attention";
        $ts = now();
        $rows = $db->mcpEventSubscriptions;
        $subs = $rows
            ->find(
                [
                    "ownerUserId" => $uid,
                    "name" => $name,
                    "resourceId" => "node",
                    "enabled" => true,
                    "expiresAt" => ['$gt' => epoch()],
                ],
                ["projection" => ["generation" => 1, "tokenId" => 1]],
            )
            ->toArray();
        if (!$subs) {
            return;
        }
        if (self::full($db, $uid, count($subs))) {
            $rows->updateMany(
                ["_id" => ['$in' => array_column($subs, "_id")]],
                ['$set' => ["truncated" => true], '$inc' => ["version" => 1]],
            );
            return;
        }
        foreach ($subs as $sub) {
            if (mode($user, $sub["tokenId"], true) !== "full") {
                continue;
            }
            $id = "evt_" . digest($sub["_id"] . ":" . $sub["generation"] . ":" . $key);
            $payload = json_encode(
                [
                    "eventId" => $id,
                    "name" => $name,
                    "timestamp" => $ts,
                    "data" => ["resourceId" => "node", "kind" => "release-available"],
                    "cursor" => null,
                ],
                JSON_THROW_ON_ERROR,
            );
            $item = [
                "subscriptionId" => $sub["_id"],
                "ownerUserId" => $uid,
                "eventType" => $name,
                "resourceType" => "operator",
                "resourceExternalId" => "node",
                "protocol" => "mcp-events",
                "subscriptionGeneration" => $sub["generation"],
                "payloadJson" => $payload,
                "status" => "PENDING",
                "attemptCount" => 0,
                "createdAtIso" => $ts,
                "nextAttemptAtIso" => $ts,
                "deleteAfter" => epoch(604800),
            ];
            $db->integrationWebhookDeliveries->updateOne(["_id" => $id], ['$setOnInsert' => $item], ["upsert" => true]);
        }
    }
    public static function deliver(Database $db, bool $demo, float $at): int
    {
        $rows = $db->integrationWebhookDeliveries;
        $due = self::QUEUE + ["nextAttemptAtIso" => ['$lte' => jobStamp($at)]];
        $count = 0;
        foreach ($rows->find($due, ["sort" => ["nextAttemptAtIso" => 1], "limit" => 4]) as $item) {
            $id = $item["_id"];
            $lease = ["status" => "SENDING", "nextAttemptAtIso" => jobStamp(microtime(true) + 60)];
            if (
                !$rows
                    ->updateOne(["_id" => $id, "status" => $item["status"]] + $due, ['$set' => $lease])
                    ->getMatchedCount()
            ) {
                continue;
            }
            $code = 410;
            try {
                $sub = $db->mcpEventSubscriptions->findOne([
                    "_id" => $item["subscriptionId"],
                    "ownerUserId" => $item["ownerUserId"],
                    "generation" => $item["subscriptionGeneration"],
                    "resourceId" => "node",
                    "name" => "operator.attention",
                    "enabled" => true,
                    "expiresAt" => ['$gt' => epoch()],
                ]);
                if (
                    $sub &&
                    $item["eventType"] === $sub["name"] &&
                    $item["resourceExternalId"] === "node" &&
                    self::allowed($db, $sub)
                ) {
                    $purpose = "mcp-events/" . $sub["_id"];
                    $keys = [unseal($purpose, $sub["secret"])];
                    if (!empty($sub["previousSecret"]) && $sub["previousSecretUntil"] > epoch()) {
                        $keys[] = unseal($purpose, $sub["previousSecret"]);
                    }
                    [$code] = Callback::send($sub["callbackUrl"], $sub["_id"], $id, $keys, $item["payloadJson"]);
                }
            } catch (\Throwable) {
                $code = 0;
            }
            $changed = ["status" => "SENT", "sentAtIso" => now(), "lastError" => ""];
            if ($code < 200 || $code >= 300) {
                $final = $code >= 400 && $code < 500 && $code !== 429;
                $n = ($item["attemptCount"] ?? 0) + ($final ? 0 : 1);
                $changed = [
                    "status" => $final || $n >= 3 ? "FAILED" : "RETRY",
                    "attemptCount" => $n,
                    "lastError" => $code ? "http_" . $code : "IOException",
                ];
                if ($changed["status"] === "RETRY") {
                    $changed["nextAttemptAtIso"] = jobStamp(microtime(true) + ($n === 1 ? 5 : 30));
                }
            }
            $rows->updateOne(["_id" => $id] + $lease, ['$set' => $changed]);
            $count++;
        }
        return $count;
    }
}
