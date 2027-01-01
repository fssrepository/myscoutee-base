<?php
declare(strict_types=1);
namespace MyScoutee;
require __DIR__ . "/settings.php";
require __DIR__ . "/oauth.php";
require __DIR__ . "/callback.php";
require __DIR__ . "/events.php";

function clientAccess(Context $ctx): array
{
    $auth = $ctx->request->header("authorization", "");
    if (!str_starts_with(strtolower($auth), "bearer ")) {
        reject(401);
    }
    $value = trim(substr($auth, 7));
    $admin = str_starts_with($ctx->request->path(), "/admin-client/");
    $mcp = str_starts_with($value, "mca_");
    $db = $ctx->db;
    if ($mcp) {
        if ($admin) {
            reject(401);
        }
        [, $origin] = endpoint($db);
        $ts = epoch();
        $grant = $db->mcpAuthorizations->findOne([
            "kind" => "grant",
            "resource" => $origin . "/mcp/private",
            "accessHash" => digest($value),
            "accessExpiresAt" => ['$gt' => $ts],
            "expiresAt" => ['$gt' => $ts],
            "revoked" => ['$ne' => true],
        ]);
        $token = connectionToken($db, $grant);
    } else {
        $token = claim(
            $ctx,
            $db,
            $value,
            $ctx->request->header("x-myscoutee-client-id", ""),
            $admin ? "admin-client" : "integration",
        );
    }
    if (!$token) {
        reject(401);
    }
    $u = $db->users->findOne(["userId" => $token["ownerUserId"]]);
    if ($admin && (!$u || !admin($u))) {
        reject(403);
    }
    if (!$u || !active($u)) {
        reject(401);
    }
    if (!$admin && text($u, "workspaceGroupId") !== "") {
        reject(403);
    }
    $access = mode($u, $token["_id"], $mcp);
    if ($access === "blocked") {
        reject(403);
    }
    $settings = $admin || text($u, "accountUserId") !== "" ? [] : catalog($ctx)->settings();
    $u["admin"] =
        $admin ||
        (!empty($settings["adminAccessEnabled"]) &&
            in_array(strtolower(text($u, "email")), $settings["adminEmails"] ?? [], true));
    return [$u, $access, $grant ?? null];
}
function clientRequest(Context $ctx, ?string $cid = null): array
{
    [$u, $access, $grant] = clientAccess($ctx);
    $uid = $u["userId"];
    $path = $ctx->request->path();
    $read = in_array($access, ["read", "full"], true);
    $personal = !$u["admin"] && empty($u["operator"]);
    if (str_ends_with($path, "/connect")) {
        $ops = [];
        if ($read && $u["admin"]) {
            $ops = ["adminOverview"];
        } elseif ($read && $personal) {
            $ops = ["listChats", "chatDetails", "chatMessages", "listNotifications"];
        }
        return [
            "connected" => true,
            "maxBatchSize" => 1000,
            "profileId" => $uid,
            "profileName" => $u["name"],
            "groupId" => null,
            "groupName" => null,
            "operations" => $ops,
            "inviteGroups" => [],
            "accessMode" => $access,
        ];
    }
    if (str_contains($path, "/mcp/events")) {
        return Events::handle($ctx, $u, $access, $grant);
    }
    if (str_ends_with($path, "/overview")) {
        if (!$u["admin"] || !admin($u) || (!$read && !str_starts_with($path, "/admin-client/"))) {
            reject(403);
        }
        try {
            $latest = $ctx->db->chats->findOne(
                ["ownerUserId" => $uid, "unread" => ['$gt' => 0], "lastSenderId" => ['$ne' => $uid]],
                ["projection" => ["dateIso" => 1], "sort" => ["dateIso" => -1]],
            );
        } catch (\MongoDB\Driver\Exception\Exception) {
            reject(503);
        }
        $version = $latest["dateIso"] ?? "";
        if (!is_string($version)) {
            reject(503);
        }
        $a = $u["activities"] ?? [];
        return [
            "attention" => [
                "unreadMessages" => activityCount($a["chat"]["all"] ?? null),
                "unreadVersion" => $version,
                "failedJobs" => activityCount($a["adminJobs"] ?? null),
            ],
        ];
    }
    if (!$read) {
        reject(403);
    }
    if (!$personal) {
        reject(403);
    }
    $q = $ctx->query;
    $limit = integer($q["limit"] ?? null, 20);
    if ($limit < 1 || $limit > 100) {
        reject(400);
    }
    if (str_ends_with($path, "/notifications")) {
        return notificationPage($ctx->db, $u, $q);
    }
    if ($cid === null) {
        return chatList($ctx->db, $u, [
            "contextFilter" => text($q, "context"),
            "cursor" => text($q, "cursor"),
            "limit" => $limit,
        ]);
    }
    if (str_ends_with($path, "/messages")) {
        return history($ctx, $u, $cid, $q);
    }
    return chatById($ctx->db, $u, $cid);
}
function clients(Server $app): void
{
    integrationSettings($app);
    oauth($app);
    foreach (["subscribe", "unsubscribe"] as $action) {
        $app->route("POST", "/integrations/v1/mcp/events/" . $action, clientRequest(...));
    }
    $app->route("POST", "/integrations/v1/connect", clientRequest(...));
    $app->route("GET", "/admin-client/v1/overview", clientRequest(...));
    foreach (
        ["chats", "chats/{id}", "chats/{id}/messages", "notifications", "query/admin/overview", "mcp/events"]
        as $path
    ) {
        $app->route("GET", "/integrations/v1/" . $path, clientRequest(...));
    }
}
