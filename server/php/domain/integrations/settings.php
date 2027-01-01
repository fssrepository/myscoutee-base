<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\Operation\FindOneAndUpdate;
use Workerman\Protocols\Http\Response;

const MODES = ["blocked", "write", "read", "full"];
const SCOPE = "myscoutee:api";
const NO_STORE = ["Cache-Control" => "no-store", "Pragma" => "no-cache"];

function demoRealm(): bool
{
    $prod = getenv("SPRING_PROFILES_ACTIVE") === "prod";
    return strtolower(getenv("CONFIG_MCP_DEMO_ENABLED") ?: ($prod ? "false" : "true")) === "true" &&
        strtolower(getenv("FIREBASE_ENABLED") ?: ($prod ? "true" : "false")) !== "true";
}
function realm(Context $ctx): Database
{
    return demoRealm() ? $ctx->server->demo : $ctx->server->real;
}
function base64Url(string $value): string
{
    return rtrim(strtr(base64_encode($value), "+/", "-_"), "=");
}
function digest(string $value): string
{
    return base64Url(hash("sha256", $value, true));
}
function randomValue(string $prefix): string
{
    return $prefix . base64Url(random_bytes(32));
}
function active(array $u): bool
{
    return $u &&
        !text($u, "deletedAtIso") &&
        !in_array(text($u, "status"), ["B", "D", "I"], true) &&
        !in_array(strtolower(text($u, "profileStatus")), ["blocked", "deleted", "inactive"], true);
}
function admin(array $u): bool
{
    return active($u) &&
        (strtolower(text($u, "hostTier")) === "admin" ||
            strtolower(text($u, "statusText")) === "admin workspace" ||
            in_array($u["userId"], ["admin-demo-ava", "admin-demo-noel"], true));
}
function validTokens(): array
{
    return ["revokedAtIso" => ['$in' => [null, ""]], "expiresAtIso" => ['$gt' => now()]];
}
function redirect(string $url): bool
{
    $parsed = parse_url($url);
    return strlen($url) <= 2048 &&
        isset($parsed["scheme"], $parsed["host"]) &&
        !isset($parsed["user"]) &&
        !isset($parsed["fragment"]) &&
        ($parsed["scheme"] === "https" ||
            ($parsed["scheme"] === "http" && in_array($parsed["host"], ["localhost", "127.0.0.1", "[::1]"], true)));
}
function endpoint(Database $db): array
{
    $doc = $db->deploymentConfigurations->findOne(
        ["_id" => "deployment-configuration"],
        ["projection" => ["integration.publicBaseUrl" => 1]],
    );
    $base = rtrim(
        $doc["integration"]["publicBaseUrl"] ?? "" ?:
        getenv("INTEGRATION_PUBLIC_BASE_URL") ?:
        (getenv("SPRING_PROFILES_ACTIVE") === "prod" ? "https" : "http") . "://localhost/api/integrations/v1",
        "/",
    );
    if (!redirect($base)) {
        reject(503);
    }
    $p = parse_url($base);
    return [$base, $p["scheme"] . "://" . $p["host"] . (isset($p["port"]) ? ":" . $p["port"] : "")];
}
function mode(array $u, ?string $token = null, bool $mcp = false): string
{
    $access = $u["integrationAccess"] ?? [];
    if (!is_array($access) || ($access && array_is_list($access)) ||
        (isset($access["mcp"]) && !is_string($access["mcp"]))) {
        return "blocked";
    }
    $clients = $access["clients"] ?? [];
    if (!is_array($clients) || ($clients && array_is_list($clients))) {
        return "blocked";
    }
    foreach ($clients as $value) {
        if (!is_string($value)) {
            return "blocked";
        }
    }
    $ceiling = (int) array_search(strtolower(text($access, "mcp")), MODES, true);
    if ($token === null) {
        return MODES[$ceiling];
    }
    $rank = (int) array_search(strtolower($clients[$token] ?? "write"), MODES, true);
    return MODES[$mcp ? min($rank, $ceiling) : $rank];
}
function tokenView(array $t, array $u): array
{
    return [
        "id" => $t["_id"],
        "name" => $t["name"],
        "prefix" => $t["tokenPrefix"],
        "createdAt" => $t["createdAtIso"],
        "expiresAt" => $t["expiresAtIso"],
        "claimedAt" => $t["claimedAtIso"] ?? null,
        "claimedAddress" => $t["claimedAddress"] ?? null,
        "lastUsedAt" => $t["lastUsedAtIso"] ?? null,
        "accessMode" => mode($u, $t["_id"]),
    ];
}
function clientView(array $t, array $u): array
{
    return [
        "clientId" => text($t, "oauthClientId") ?: $t["_id"],
        "manual" => empty($t["oauthClientId"]),
        "redirectUri" => text($t, "redirectUri"),
        "token" => tokenView($t, $u),
    ];
}
function tokens(Database $db, string $owner): array
{
    return $db->integrationTokens
        ->find(["ownerUserId" => $owner] + validTokens(), ["sort" => ["createdAtIso" => -1]])
        ->toArray();
}
function claim(Context $ctx, Database $db, string $value, string $id, string $scope): ?array
{
    $id = strtolower($id);
    if (!str_starts_with($value, "msc_") || !preg_match('/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/D', $id)) {
        return null;
    }
    $hash = digest($id);
    $match = validTokens() + [
        "scope" => $scope === "integration" ? ['$in' => [null, "", $scope]] : $scope,
        "tokenHash" => digest($value),
        "claimedClientIdHash" => ['$in' => [null, "", $hash]],
    ];
    $ts = now();
    $fields = [
        "claimedClientIdHash" => $hash,
        "lastUsedAtIso" => $ts,
        "claimedAtIso" => ['$ifNull' => ['$claimedAtIso', $ts]],
        "claimedAddress" => ['$ifNull' => ['$claimedAddress', ['$literal' => $ctx->connection->getRemoteIp()]]],
    ];
    return $db->integrationTokens->findOneAndUpdate(
        $match,
        [['$set' => $fields]],
        ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
    );
}
function issue(Database $db, array $u, string $scope, array $input, string $callback = "", string $client = ""): array
{
    $owned = array_filter(tokens($db, $u["userId"]), fn($t) => ($t["scope"] ?? "integration") === $scope);
    if ($client) {
        foreach ($owned as $t) {
            if (($t["oauthClientId"] ?? "") === $client) {
                return [$t, null];
            }
        }
    }
    if (count($owned) >= 3) {
        reject(409);
    }
    $days = $input["expiresInDays"] ?? 90;
    if (!is_int($days) || $days < 1 || $days > 365) {
        reject(400);
    }
    $value = randomValue("msc_");
    $expires = new \DateTimeImmutable("now", new \DateTimeZone("UTC"))
        ->modify("+$days days")
        ->format("Y-m-d\TH:i:s.v\Z");
    $token = [
        "_id" => uuid(),
        "ownerUserId" => $u["userId"],
        "scope" => $scope,
        "name" => mb_substr(text($input, "name"), 0, 80) ?: "Integration key " . (count($owned) + 1),
        "tokenHash" => digest($value),
        "tokenPrefix" => substr($value, 0, 12),
        "createdAtIso" => now(),
        "expiresAtIso" => $expires,
        "redirectUri" => $callback,
        "oauthClientId" => $client,
    ];
    $db->integrationTokens->insertOne($token);
    return [$token, $value];
}
function saveAccess(Database $db, array $u, string $scope, array $owned, array $data): array
{
    $revision = $data["accessRevision"] ?? null;
    $mcp = $data["mcpAccess"] ?? "";
    $clients = $data["clients"] ?? [];
    if (!is_int($revision) || $revision < 0 || !in_array($mcp, MODES, true) || !is_array($clients)) {
        reject(400);
    }
    $values = $allowed = $seen = [];
    foreach ($owned as $t) {
        $values[$t["_id"]] = strtoupper(mode($u, $t["_id"]));
        $allowed[$t["_id"]] = in_array($t["scope"] ?? "integration", [$scope, "mcp"], true);
    }
    foreach ($clients as $c) {
        $id = text($c, "id");
        if (!$id || isset($seen[$id]) || !in_array(text($c, "accessMode"), MODES, true)) {
            reject(400);
        }
        if (empty($allowed[$id])) {
            reject(409);
        }
        $values[$id] = strtoupper($c["accessMode"]);
        $seen[$id] = true;
    }
    $match =
        ["userId" => $u["userId"]] +
        ($revision
            ? ["integrationAccess.revision" => $revision]
            : ['$or' => [["integrationAccess" => null], ["integrationAccess.revision" => 0]]]);
    $value = ["revision" => $revision + 1, "mcp" => strtoupper($mcp), "clients" => (object) $values];
    if (!$db->users->updateOne($match, ['$set' => ["integrationAccess" => $value]])->getMatchedCount()) {
        reject(409);
    }
    $value["clients"] = $values;
    return $value;
}
function integrationSettings(Server $app): void
{
    foreach (
        ["integration" => "/integrations", "admin-client" => "/admin/client-api", "mcp" => "/integrations/mcp"]
        as $kind => $path
    ) {
        $clients = $path . ($kind === "mcp" ? "/clients" : "/tokens");
        $actor = function (Context $ctx) use ($kind) {
            $u = identify($ctx);
            if ($kind === "admin-client" && !admin($u)) {
                reject(403);
            }
            return $u;
        };
        $settings = function (Context $ctx) use ($actor, $kind) {
            $u = $actor($ctx);
            $owned = tokens($ctx->db, $u["userId"]);
            if ($ctx->request->method() === "PUT") {
                $u["integrationAccess"] = saveAccess($ctx->db, $u, $kind, $owned, $ctx->body());
            }
            [$base, $origin] = endpoint($ctx->db);
            $mcp = [
                "resource" => $origin . "/mcp/private",
                "maxClients" => 3,
                "remoteEnabled" => demoRealm() === $ctx->demo,
                "accessMode" => mode($u),
                "clients" => [],
            ];
            $keys = [];
            foreach ($owned as $t) {
                if (($t["scope"] ?? "") === "mcp") {
                    $mcp["clients"][] = clientView($t, $u);
                } elseif (($t["scope"] ?? "integration") === $kind) {
                    $keys[] = tokenView($t, $u);
                }
            }
            return $kind === "mcp"
                ? $mcp
                : [
                    "baseUrl" => $kind === "admin-client" ? "/api/admin-client/v1" : $base,
                    "maxActiveTokens" => 3,
                    "maxBatchSize" => 1000,
                    "tokens" => $keys,
                    "mcp" => $mcp,
                    "accessRevision" => $u["integrationAccess"]["revision"] ?? 0,
                ];
        };
        $app->route("GET", $path . "/settings", $settings);
        if ($kind !== "mcp") {
            $app->route("PUT", $path . "/settings", $settings);
        }
        $app->route("POST", $clients, function (Context $ctx) use ($actor, $kind) {
            $u = $actor($ctx);
            $data = $ctx->request->rawBody() !== "" ? $ctx->body() : [];
            $uri = $kind === "mcp" ? text($data, "redirectUri") : "";
            if (
                $kind === "mcp" &&
                (!text($data, "name") || mb_strlen(text($data, "name")) > 80 || ($uri && !redirect($uri)))
            ) {
                reject(400);
            }
            [$t, $value] = issue($ctx->db, $u, $kind, $data, $uri);
            return json(
                $kind === "mcp"
                    ? ["client" => clientView($t, $u), "secret" => $value]
                    : ["token" => tokenView($t, $u), "value" => $value],
                200,
                NO_STORE,
            );
        });
        $app->route("DELETE", $clients . "/{id}", function (Context $ctx, string $id) use ($actor, $kind) {
            $match = ["ownerUserId" => $actor($ctx)["userId"], "_id" => $id, "scope" => $kind];
            $result = $ctx->db->integrationTokens->updateOne($match, ['$set' => ["revokedAtIso" => now()]]);
            if (!$result->getMatchedCount()) {
                reject(404);
            }
            if ($kind === "mcp") {
                $ctx->db->mcpAuthorizations->updateMany(["tokenId" => $id], ['$set' => ["revoked" => true]]);
            }
            return new Response(200, HEADERS);
        });
    }
}
