<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\BSON\UTCDateTime;
require_once __DIR__ . "/../media/session.php";
use MongoDB\Operation\FindOneAndUpdate;
use MongoDB\Driver\Exception\BulkWriteException;
require_once __DIR__ . "/identity.php";
require_once __DIR__ . "/../access/policy.php";
const OPAQUE = '/^[A-Za-z0-9._:-]{1,128}$/D';

function now(): string
{
    return new \DateTimeImmutable("now", new \DateTimeZone("UTC"))->format("Y-m-d\TH:i:s.v\Z");
}
function sessionId(Context $ctx): string
{
    $id = trim($ctx->request->header("x-app-session-id", ""));
    if (!$id && strtolower($ctx->request->header("upgrade", "")) === "websocket") {
        $id = text($ctx->query, "sessionId");
    }
    return $id;
}
function identify(Context $ctx, bool $login = false): array
{
    if (!$login && $ctx->delegated) {
        return $ctx->delegated;
    }
    $sid = sessionId($ctx);
    $auth = $ctx->request->header("authorization", "");
    $ws = strtolower($ctx->request->header("upgrade", "")) === "websocket";
    $states = $ctx->db->userSessionStates;
    $u = null;
    $member =
        getenv("SPRING_PROFILES_ACTIVE") === "dev" && getenv("FIREBASE_ENABLED") === "false"
            ? strtolower(trim(getenv("MEMBER_USER") ?: ""))
            : "";
    if ($ctx->demo) {
        if (str_starts_with(strtolower($auth), "bearer ") || ($ws && isset($ctx->query["token"]))) {
            reject(401);
        }
        $id = trim($ctx->request->header("x-demo-user-id", "")) ?: ($ws ? text($ctx->query, "userId") : "");
        if ($id === "") {
            reject(401);
        }
        if (!$login) {
            $state = $states->findOne(["_id" => $id], ["projection" => ["activeSessions.sessionId" => 1]]);
            if (
                $state &&
                (!preg_match(OPAQUE, $sid) ||
                    !in_array($sid, array_column($state["activeSessions"], "sessionId"), true))
            ) {
                reject(401);
            }
        }
    } elseif ($member && !$auth && !$login && !($ws && isset($ctx->query["token"]))) {
        $u = $ctx->db->users->findOne(["email" => $member]);
        if (!$u) {
            reject(401);
        }
        $id = $u["userId"];
        $state = $states->findOne(["_id" => $id], ["projection" => ["activeSessions.sessionId" => 1]]);
        if (
            $state &&
            (!preg_match(OPAQUE, $sid) || !in_array($sid, array_column($state["activeSessions"], "sessionId"), true))
        ) {
            reject(401);
        }
    } else {
        if ($login) {
            reject(401);
        }
        $token = str_starts_with(strtolower($auth), "bearer ")
            ? trim(substr($auth, 7))
            : ($ws
                ? text($ctx->query, "token")
                : "");
        $parts = explode(".", $token);
        if (strlen($token) > 1024 || count($parts) !== 3 || !preg_match('/^[0-9a-f]{64}$/D', $parts[2])) {
            reject(401);
        }
        $id = base64_decode(strtr($parts[0], "-_", "+/"), true);
        $session = base64_decode(strtr($parts[1], "-_", "+/"), true);
        if (!$id || !$session || !preg_match(OPAQUE, $session) || ($sid && $sid !== $session)) {
            reject(401);
        }
        $sid = $session;
        $match = [
            "sessionId" => $sid,
            "accessTokenHash" => hash("sha256", $token),
            "accessTokenExpiresAt" => ['$gt' => new UTCDateTime()],
        ];
        if (
            !$states->findOne(
                ["_id" => $id, "activeSessions" => ['$elemMatch' => $match]],
                ["projection" => ["_id" => 1]],
            )
        ) {
            reject(401);
        }
    }
    $u ??= $ctx->db->users->findOne(["userId" => $id]);
    if (!$u) {
        reject(401);
    }
    $cfg = catalog($ctx)->settings();
    $email = strtolower(text($u, "email"));
    $u["admin"] =
        $email !== "" && ($cfg["adminAccessEnabled"] ?? false) && in_array($email, $cfg["adminEmails"] ?? [], true);
    $u["operator"] =
        ($u["operator"] ?? false) === true ||
        (!$ctx->demo && $email !== "" && $email === strtolower(getenv("OPERATOR_USER") ?: ""));
    $u["sessionId"] = $sid;
    return $u;
}
function clientInfo(string $agent): array
{
    $ua = strtolower($agent);
    $detect = function (array $values, string $fallback) use ($ua) {
        foreach ($values as $token => $label) {
            if (str_contains($ua, $token)) {
                return $label;
            }
        }
        return $fallback;
    };
    $browser = $detect(
        ["edg/" => "Edge", "firefox/" => "Firefox", "chrome/" => "Chrome", "crios/" => "Chrome", "safari/" => "Safari"],
        "Browser",
    );
    $os = $detect(
        [
            "android" => "Android",
            "iphone" => "iOS",
            "ipad" => "iOS",
            "windows" => "Windows",
            "mac os" => "macOS",
            "macintosh" => "macOS",
            "linux" => "Linux",
        ],
        "unknown OS",
    );
    $device = preg_match("/android|mobile|iphone/", $ua) ? "mobile" : "desktop";
    return [
        "clientLabel" => "$browser on $os $device",
        "browser" => $browser,
        "operatingSystem" => $os,
        "deviceType" => $device,
        "userAgentHash" => hash("sha256", $agent),
    ];
}
function login(Context $ctx): \Workerman\Protocols\Http\Response
{
    $body = $ctx->body();
    $sid = sessionId($ctx);
    $attempt = text($body, "attemptId");
    if (!preg_match(OPAQUE, $sid) || !preg_match(OPAQUE, $attempt)) {
        reject(400);
    }
    $real = loginProof($ctx, $body);
    $id = ($real["user"] ?? identify($ctx, true))["userId"];
    $limit = (int) (getenv("AUTH_MAX_ACTIVE_SESSIONS") ?: -1);
    $states = $ctx->db->userSessionStates;
    $audits = $ctx->db->userLoginAudits;
    $audit = $audits->findOne(["attemptId" => $attempt]);
    $existing = !!$audit;
    $key = ["_id" => $id];
    if (!$audit) {
        $ts = now();
        $agent = clientInfo($ctx->request->header("user-agent", ""));
        $provider = strtolower(text($body, "provider"));
        if (!in_array($provider, ["demo", "google", "facebook", "email", "firebase"], true)) {
            $provider = "unknown";
        }
        if ($real) {
            $provider = $real["provider"];
        }
        try {
            $states->updateOne(
                $key,
                [
                    '$setOnInsert' => [
                        "userId" => $id,
                        "activeSessions" => [],
                        "createdDate" => $ts,
                        "updatedDate" => $ts,
                    ],
                ],
                ["upsert" => true],
            );
        } catch (BulkWriteException $e) {
            if ($e->getCode() !== 11000) {
                throw $e;
            }
        }
        $match = $key + ["activeSessions.sessionId" => ['$ne' => $sid]];
        if ($limit > 0) {
            $match["activeSessions." . ($limit - 1)] = ['$exists' => false];
        }
        $entry = [
            "sessionId" => $sid,
            "clientLabel" => $agent["clientLabel"],
            "provider" => $provider,
            "createdAtIso" => $ts,
            "lastSeenAtIso" => $ts,
            "emailVerified" => $real["verified"] ?? false,
        ];
        $after = ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER];
        $state = $states->findOneAndUpdate(
            $match,
            ['$push' => ["activeSessions" => $entry], '$set' => ["updatedDate" => $ts]],
            $after,
        );
        if (!$state) {
            $state = $states->findOneAndUpdate(
                $key + ["activeSessions.sessionId" => $sid],
                ['$set' => ['activeSessions.$.lastSeenAtIso' => $ts, "updatedDate" => $ts]],
                $after,
            );
            $existing = !!$state;
        }
        $audit = $agent + [
            "userId" => $id,
            "sessionId" => $sid,
            "attemptId" => $attempt,
            "provider" => $provider,
            "outcome" => $state ? "ACCEPTED" : "BLOCKED_LIMIT",
            "attemptedAtIso" => $ts,
            "sourceAddress" => $ctx->connection->getRemoteIp(),
        ];
        try {
            $audits->insertOne($audit);
        } catch (BulkWriteException $e) {
            if ($e->getCode() !== 11000) {
                throw $e;
            }
            $audit = $audits->findOne(["attemptId" => $attempt]);
        }
    }
    if (!$audit || $audit["userId"] !== $id || $audit["sessionId"] !== $sid) {
        reject(409);
    }
    $state ??= $states->findOne($key);
    $accepted = $audit["outcome"] === "ACCEPTED";
    return json(
        [
            "accepted" => $accepted,
            "existingSession" => $existing,
            "outcome" => $audit["outcome"],
            "activeSessionCount" => count($state["activeSessions"] ?? []),
            "maxActiveSessions" => $limit,
            "session" => $accepted && $real ? issueSession($ctx, $real, $sid) : null,
            "message" => $accepted ? null : message($ctx, "account.login.session.limit"),
        ],
        $accepted ? 200 : 409,
        ["Pragma" => "no-cache"],
    );
}
function sessions(Server $app): void
{
    $app->route("POST", "/auth/session/login", login(...));
    $app->route("POST", "/auth/me/logout", function (Context $ctx) {
        $u = identify($ctx);
        $ctx->db->userSessionStates->updateOne(
            ["_id" => $u["userId"]],
            ['$pull' => ["activeSessions" => ["sessionId" => $u["sessionId"]]], '$set' => ["updatedDate" => now()]],
        );
        return ["submitted" => true, "message" => null];
    });
    $app->route("GET", "/auth/me", function (Context $ctx) {
        $u = identify($ctx);
        return issueMedia($ctx, $u, json(profile($u)));
    });
}
