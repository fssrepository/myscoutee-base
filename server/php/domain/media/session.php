<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\BSON\UTCDateTime;
use Workerman\Protocols\Http\Response;
const MEDIA_COOKIE = "myscoutee_media_session";

function issueMedia(Context $ctx, array $user, Response $response): Response
{
    $sid = sessionId($ctx);
    if (!$sid) {
        return $response;
    }
    $uid = $user["userId"];
    $states = $ctx->db->userSessionStates;
    $old = $ctx->request->cookie(MEDIA_COOKIE, "");
    if (
        $old &&
        strlen($old) <= 512 &&
        str_starts_with($old, "demo.") === $ctx->demo &&
        $states->findOne(
            [
                "_id" => $uid,
                "activeSessions" => ['$elemMatch' => ["sessionId" => $sid, "mediaTokenHash" => hash("sha256", $old)]],
            ],
            ["projection" => ["_id" => 1]],
        )
    ) {
        return $response;
    }
    $value =
        ($ctx->demo ? "demo." : "") .
        rtrim(strtr(base64_encode($uid), "+/", "-_"), "=") .
        "." .
        bin2hex(random_bytes(32));
    if (
        $states
            ->updateOne(
                ["_id" => $uid, "activeSessions.sessionId" => $sid],
                ['$set' => ['activeSessions.$.mediaTokenHash' => hash("sha256", $value)]],
            )
            ->getMatchedCount()
    ) {
        $response->header(
            "Set-Cookie",
            MEDIA_COOKIE .
                "=" .
                $value .
                "; Path=/; HttpOnly; SameSite=Strict" .
                ($ctx->connection->transport === "ssl" ? "; Secure" : ""),
        );
    }
    return $response;
}

function mediaViewer(Context $ctx): array
{
    if ($ctx->mediaActor) {
        return $ctx->mediaActor;
    }
    $value = $ctx->request->cookie(MEDIA_COOKIE, "");
    if (strlen($value) > 512 || !preg_match('/^(demo\.)?([a-zA-Z0-9_-]+)\.[0-9a-f]{64}$/D', $value, $m)) {
        reject(401);
    }
    $uid = base64_decode(strtr($m[2], "-_", "+/"), true);
    if (!$uid) {
        reject(401);
    }
    $db = $m[1] ? $ctx->server->demo : $ctx->server->real;
    $criteria = ["mediaTokenHash" => hash("sha256", $value)];
    if (!$m[1]) {
        $criteria["accessTokenExpiresAt"] = ['$gt' => new UTCDateTime()];
    }
    if (
        !$db->userSessionStates->findOne(
            ["_id" => $uid, "activeSessions" => ['$elemMatch' => $criteria]],
            ["projection" => ["_id" => 1]],
        )
    ) {
        reject(401);
    }
    return mediaProfile($ctx, $db, $uid);
}
function mediaProfile(Context $ctx, \MongoDB\Database $db, string $uid): array
{
    $user = $db->users->findOne(
        ["userId" => $uid],
        ["projection" => ["userId" => 1, "email" => 1, "workspaceGroupId" => 1]],
    );
    if (!$user) {
        reject(403);
    }
    $cfg = ($ctx->server->catalogs[spl_object_id($db)] ??= new Catalog($db, $db !== $ctx->server->real))->settings();
    $user["admin"] =
        ($cfg["adminAccessEnabled"] ?? false) &&
        in_array(strtolower(text($user, "email")), $cfg["adminEmails"] ?? [], true);
    return [$db, $user];
}
