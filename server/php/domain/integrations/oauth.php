<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\BSON\UTCDateTime;
use MongoDB\Database;
use Workerman\Protocols\Http\Response;
const GRANTS = ["authorization_code", "refresh_token"];
function epoch(int $offset = 0): UTCDateTime
{
    return new UTCDateTime((int) (microtime(true) * 1000) + $offset * 1000);
}
function oauthError(string $error = "invalid_grant", int $status = 400): Response
{
    return json(["error" => $error], $status, NO_STORE);
}
function registerClient(Context $ctx): Response
{
    $data = $ctx->body();
    $name = text($data, "client_name");
    $urls = $data["redirect_uris"] ?? [];
    $grants = $data["grant_types"] ?? ["authorization_code"];
    if (
        !$name ||
        mb_strlen($name) > 80 ||
        !is_array($urls) ||
        !$urls ||
        count($urls) > 5 ||
        ($data["scope"] ?? SCOPE) !== SCOPE ||
        ($data["token_endpoint_auth_method"] ?? "none") !== "none" ||
        ($data["response_types"] ?? ["code"]) !== ["code"] ||
        !is_array($grants) ||
        !in_array("authorization_code", $grants, true) ||
        array_diff($grants, GRANTS)
    ) {
        return oauthError("invalid_client_metadata");
    }
    foreach ($urls as $url) {
        if (!is_string($url) || !redirect($url)) {
            return oauthError("invalid_request");
        }
    }
    $rows = realm($ctx)->mcpOAuthClients;
    if (
        $rows->countDocuments(["createdAt" => ['$gt' => epoch(-60)]], ["limit" => 60]) >= 60 ||
        $rows->countDocuments([], ["limit" => 10000]) >= 10000
    ) {
        return oauthError("temporarily_unavailable", 429);
    }
    $id = "mcp_" . uuid();
    $urls = array_values(array_unique($urls));
    $rows->insertOne([
        "_id" => $id,
        "name" => $name,
        "redirectUris" => $urls,
        "createdAt" => epoch(),
        "expiresAt" => epoch(90 * 86400),
    ]);
    return json(
        [
            "client_id" => $id,
            "client_id_issued_at" => time(),
            "client_name" => $name,
            "redirect_uris" => $urls,
            "token_endpoint_auth_method" => "none",
            "grant_types" => GRANTS,
            "response_types" => ["code"],
            "scope" => SCOPE,
        ],
        201,
        NO_STORE,
    );
}
function registered(Database $db, string $id): ?array
{
    return str_starts_with($id, "mcp_")
        ? $db->mcpOAuthClients->findOne(["_id" => $id, "expiresAt" => ['$gt' => epoch()]])
        : $db->integrationTokens->findOne(
            ["_id" => $id, "scope" => "mcp", "oauthClientId" => ['$in' => ["", null]]] + validTokens(),
        );
}
function authorize(Context $ctx): Response
{
    $u = identify($ctx);
    $uid = $u["userId"];
    if ($ctx->demo !== demoRealm()) {
        reject(403);
    }
    $consent = str_ends_with($ctx->request->path(), "/consent");
    $data = $ctx->body();
    $auth = $consent ? $data["authorization"] ?? [] : $data;
    if (!is_array($auth)) {
        reject(400);
    }
    [, $origin] = endpoint($ctx->db);
    $resource = $origin . "/mcp/private";
    $client = text($auth, "clientId");
    $uri = text($auth, "redirectUri");
    $challenge = text($auth, "codeChallenge");
    $state = $auth["state"] ?? null;
    $entry = registered($ctx->db, $client);
    if (
        !$entry ||
        text($auth, "responseType") !== "code" ||
        text($auth, "codeChallengeMethod") !== "S256" ||
        !preg_match('/^[a-zA-Z0-9_-]{43}$/D', $challenge) ||
        text($auth, "scope") !== SCOPE ||
        text($auth, "resource") !== $resource ||
        ($state !== null && (!is_string($state) || mb_strlen($state) > 1024)) ||
        !redirect($uri) ||
        !in_array($uri, $entry["redirectUris"] ?? [$entry["redirectUri"]], true)
    ) {
        reject(400);
    }
    if (($entry["ownerUserId"] ?? $uid) !== $uid || ($consent && ($data["profileId"] ?? $uid) !== $uid)) {
        reject(403);
    }
    $public = str_starts_with($client, "mcp_");
    if (!$consent) {
        $t = $public
            ? $ctx->db->integrationTokens->findOne(
                ["oauthClientId" => $client, "ownerUserId" => $uid, "scope" => "mcp"] + validTokens(),
            )
            : $entry;
        return json([
            "clientName" => $entry["name"],
            "profileName" => $u["name"],
            "groupName" => null,
            "redirectUri" => $uri,
            "profileId" => $uid,
            "accessMode" => mode($u, $t["_id"] ?? "", true),
        ]);
    }
    $reply = ["error" => "access_denied", "iss" => $origin];
    if (($data["approve"] ?? false) === true) {
        if (mode($u) === "blocked") {
            reject(400);
        }
        $t = $public ? issue($ctx->db, $u, "mcp", $entry, $uri, $client)[0] : $entry;
        $code = randomValue("mcc_");
        $ctx->db->mcpAuthorizations->insertOne([
            "_id" => digest($code),
            "kind" => "code",
            "clientId" => $client,
            "tokenId" => $t["_id"],
            "ownerUserId" => $uid,
            "resource" => $resource,
            "redirectUri" => $uri,
            "challenge" => $challenge,
            "expiresAt" => epoch(300),
            "revoked" => false,
        ]);
        $reply = ["code" => $code, "iss" => $origin];
    }
    if ($state !== null) {
        $reply["state"] = $state;
    }
    return json(["url" => $uri . (str_contains($uri, "?") ? "&" : "?") . http_build_query($reply)], 200, NO_STORE);
}
function connectionToken(Database $db, ?array $grant): ?array
{
    if (!$grant) {
        return null;
    }
    $t = $db->integrationTokens->findOne(
        ["_id" => $grant["tokenId"], "ownerUserId" => $grant["ownerUserId"], "scope" => "mcp"] + validTokens(),
    );
    return $t && (text($t, "oauthClientId") ?: $t["_id"]) === $grant["clientId"] ? $t : null;
}
function exchange(Context $ctx): Response
{
    $req = $ctx->request;
    if (!str_starts_with($req->header("content-type", ""), "application/x-www-form-urlencoded")) {
        return oauthError("invalid_request");
    }
    $data = [];
    foreach (explode("&", $req->rawBody()) as $part) {
        [$name, $value] = array_pad(explode("=", $part, 2), 2, "");
        $key = urldecode($name);
        if (isset($data[$key])) {
            return oauthError("invalid_request");
        }
        $data[$key] = urldecode($value);
    }
    $id = text($data, "client_id");
    $password = $data["client_secret"] ?? null;
    if ($auth = $req->header("authorization", "")) {
        if (!str_starts_with(strtolower($auth), "basic ") || $password !== null) {
            return oauthError("invalid_request");
        }
        $parts = explode(":", base64_decode(substr($auth, 6), true) ?: "", 2);
        if (count($parts) !== 2) {
            return oauthError("invalid_client");
        }
        [$id, $password] = array_map("urldecode", $parts);
    }
    $db = realm($ctx);
    if (!registered($db, $id)) {
        return oauthError("invalid_client");
    }
    if (str_starts_with($id, "mcp_")) {
        if ($password !== null) {
            return oauthError("unauthorized_client");
        }
    } elseif (!$password || (claim($ctx, $db, $password, $id, "mcp")["_id"] ?? null) !== $id) {
        return oauthError("unauthorized_client");
    }
    [, $origin] = endpoint($db);
    $resource = $origin . "/mcp/private";
    if (text($data, "resource") !== $resource) {
        return oauthError("invalid_target");
    }
    if (($data["scope"] ?? SCOPE) !== SCOPE) {
        return oauthError("invalid_scope");
    }
    $rows = $db->mcpAuthorizations;
    $match = [
        "clientId" => $id,
        "resource" => $resource,
        "revoked" => ['$ne' => true],
        "expiresAt" => ['$gt' => epoch()],
    ];
    $access = randomValue("mca_");
    $refresh = randomValue("mcr_");
    $fields = ["accessHash" => digest($access), "refreshHash" => digest($refresh), "accessExpiresAt" => epoch(3600)];
    $grantType = text($data, "grant_type");
    if ($grantType === "authorization_code") {
        $verifier = text($data, "code_verifier");
        if (!preg_match('/^[A-Za-z0-9._~-]{43,128}$/D', $verifier)) {
            return oauthError();
        }
        $code = $rows->findOneAndDelete(
            $match + [
                "_id" => digest(text($data, "code")),
                "kind" => "code",
                "challenge" => digest($verifier),
                "redirectUri" => text($data, "redirect_uri"),
            ],
        );
        $token = connectionToken($db, $code);
        if (!$token) {
            return oauthError();
        }
        $expires = new UTCDateTime(new \DateTimeImmutable($token["expiresAtIso"]));
        $rows->insertOne(
            [
                "_id" => uuid(),
                "kind" => "grant",
                "clientId" => $id,
                "resource" => $resource,
                "revoked" => false,
                "tokenId" => $token["_id"],
                "ownerUserId" => $token["ownerUserId"],
                "expiresAt" => $expires,
                "usedRefreshHashes" => [],
            ] + $fields,
        );
    } elseif ($grantType === "refresh_token") {
        $old = digest(text($data, "refresh_token"));
        $grant = $rows->findOneAndUpdate($match + ["kind" => "grant", "refreshHash" => $old], [
            '$set' => $fields,
            '$push' => ["usedRefreshHashes" => $old],
        ]);
        if (!$grant) {
            $rows->updateMany(
                ["clientId" => $id, "kind" => "grant", "usedRefreshHashes" => $old],
                ['$set' => ["revoked" => true]],
            );
            return oauthError();
        }
        if (!connectionToken($db, $grant)) {
            return oauthError();
        }
        $expires = $grant["expiresAt"];
    } else {
        return oauthError("unsupported_grant_type");
    }
    return json(
        [
            "access_token" => $access,
            "refresh_token" => $refresh,
            "token_type" => "Bearer",
            "scope" => SCOPE,
            "expires_in" => min(3600, max(0, $expires->toDateTime()->getTimestamp() - time())),
        ],
        200,
        NO_STORE,
    );
}
function oauth(Server $app): void
{
    $app->route("POST", "/integrations/mcp/authorization", authorize(...));
    $app->route("POST", "/integrations/mcp/consent", authorize(...));
    $app->route("POST", "/mcp/oauth/register", registerClient(...));
    $app->route("POST", "/mcp/oauth/token", exchange(...));
    $app->route("GET", "/mcp/oauth/resource", function (Context $ctx) {
        [, $origin] = endpoint(realm($ctx));
        return [
            "resource" => $origin . "/mcp/private",
            "authorization_servers" => [$origin],
            "scopes_supported" => [SCOPE],
            "bearer_methods_supported" => ["header"],
        ];
    });
    $app->route("GET", "/mcp/oauth/metadata", function (Context $ctx) {
        [, $origin] = endpoint(realm($ctx));
        return [
            "issuer" => $origin,
            "authorization_endpoint" => $origin . "/mcp/authorize",
            "token_endpoint" => $origin . "/api/mcp/oauth/token",
            "registration_endpoint" => $origin . "/api/mcp/oauth/register",
            "response_types_supported" => ["code"],
            "grant_types_supported" => GRANTS,
            "token_endpoint_auth_methods_supported" => ["none", "client_secret_basic", "client_secret_post"],
            "code_challenge_methods_supported" => ["S256"],
            "scopes_supported" => [SCOPE],
            "authorization_response_iss_parameter_supported" => true,
        ];
    });
}
