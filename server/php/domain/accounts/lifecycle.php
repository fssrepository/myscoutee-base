<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Response;

const FACEBOOK_CALLBACK = "/auth/facebook/data-deletion";
function scheduleDeletion(Context $ctx, array $lookup, string $source): bool
{
    $ts = now();
    $fields = [
        "status" => "D",
        "profileStatus" => "deleted",
        "deletedAtIso" => $ts,
        "accountPurgePendingCounterTracked" => true,
        "previousProfileStatus" => [
            '$cond' => [
                ['$eq' => ['$profileStatus', "deleted"]],
                '$previousProfileStatus',
                ['$ifNull' => ['$profileStatus', "public"]],
            ],
        ],
    ];
    $before = $ctx->db->users->findOneAndUpdate(
        $lookup,
        [['$set' => $fields]],
        ["projection" => ["userId" => 1, "accountPurgePendingCounterTracked" => 1]],
    );
    if (!$before) {
        return false;
    }
    if (empty($before["accountPurgePendingCounterTracked"])) {
        adjustPending($ctx->db, 1, $ts);
    }
    $uid = $before["userId"];
    $ctx->db->userSessionActions->insertOne([
        "userId" => $uid,
        "syncKey" => uuid(),
        "action" => "delete",
        "metadata" => $source,
        "createdDate" => $ts,
        "createdUser" => $uid,
        "updatedDate" => $ts,
        "updatedUser" => $uid,
    ]);
    return true;
}
function facebookDeletion(Context $ctx): Response
{
    $signed = $ctx->request->post("signed_request");
    if (!is_string($signed)) {
        reject(400);
    }
    $secret = getenv("FACEBOOK_APP_SECRET");
    if (!$secret) {
        reject(503);
    }
    $parts = explode(".", trim($signed));
    if (count($parts) !== 2) {
        reject(400);
    }
    [$sig, $payload] = $parts;
    $actual = base64_decode(strtr($sig, "-_", "+/"), true);
    if (!$actual || !hash_equals(hash_hmac("sha256", $payload, $secret, true), $actual)) {
        reject(400);
    }
    $data = json_decode(base64_decode(strtr($payload, "-_", "+/"), true) ?: "", true);
    if (
        !is_array($data) ||
        !in_array(strtoupper(text($data, "algorithm")), ["", "HMAC-SHA256"], true) ||
        (!is_int($data["user_id"] ?? null) && !is_string($data["user_id"] ?? null))
    ) {
        reject(400);
    }
    $id = trim((string) $data["user_id"]);
    if ($id === "") {
        reject(400);
    }
    scheduleDeletion($ctx, ["facebookId" => $id], "facebook-data-deletion");
    $code = "FB" . strtoupper(substr(hash("sha256", $id), 0, 24));
    $origin = getenv("EMAIL_BASE_URL");
    if ($origin === false) {
        $origin = getenv("SPRING_PROFILES_ACTIVE") === "prod" ? "https://localhost" : "http://localhost";
    }
    return json([
        "url" =>
            rtrim(trim($origin) ?: "https://myscoutee.com", "/") . "/api" . FACEBOOK_CALLBACK . "/status?code=" . $code,
        "confirmation_code" => $code,
    ]);
}
function lifecycle(Server $app): void
{
    $app->route("GET", FACEBOOK_CALLBACK . "/status", function (Context $ctx) {
        $code = htmlspecialchars(text($ctx->query, "code"), ENT_QUOTES | ENT_SUBSTITUTE, "UTF-8");
        return new Response(
            200,
            ["Content-Type" => "text/html; charset=utf-8"] + HEADERS,
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>MyScoutee data deletion status</title><style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;margin:0;background:#f6f7fb;color:#10233f;}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border:1px solid #d8e0ee;border-radius:12px;box-shadow:0 16px 40px rgba(16,35,63,.08);}h1{margin:0 0 12px;font-size:28px;line-height:1.15;}p{font-size:16px;line-height:1.6;color:#41516d;}strong{color:#10233f;}</style></head><body><main><h1>MyScoutee data deletion status</h1>" .
                ($code != ""
                    ? "<p>Confirmation code: <strong>" .
                        $code .
                        "</strong></p><p>The deletion request has been received. If it matches an existing MyScoutee account, that account is scheduled for deletion through the same account deletion flow used in the app.</p>"
                    : "<p>No confirmation code was provided. If you requested deletion through Meta/Facebook, use the status URL returned with the confirmation response.</p>") .
                "<p>Deleted accounts can be reactivated within 30 days. After that window, eligible account data is permanently purged or anonymized according to the privacy policy.</p></main></body></html>",
        );
    });
    $app->route("POST", FACEBOOK_CALLBACK, facebookDeletion(...));
    $app->route("POST", "/auth/me/delete", function (Context $ctx) {
        $uid = identify($ctx)["userId"];
        $data = $ctx->request->rawBody() !== "" ? $ctx->body() : [];
        if (!in_array(text($data, "userId"), ["", $uid], true)) {
            reject(403);
        }
        if (!$ctx->demo) {
            requirePermission($ctx->db, "user.profile.delete", $uid, $uid, $uid);
        }
        return json(["submitted" => scheduleDeletion($ctx, ["userId" => $uid], "status:D"), "message" => null]);
    });
}

function adjustPending(\MongoDB\Database $db, int $delta, string $ts): void
{
    $db->notificationRuleConfigs->updateOne(
        ["baseGroupId" => null, "ruleKey" => "account-purge"],
        [
            [
                '$set' => [
                    "runState.pendingCount" => [
                        '$max' => [0, ['$add' => [['$ifNull' => ['$runState.pendingCount', 0]], $delta]]],
                    ],
                    "runState.pendingCountUnit" => "admin.jobs.table.affected",
                    "runState.pendingCountUpdatedAtIso" => $ts,
                ],
            ],
        ],
    );
}
