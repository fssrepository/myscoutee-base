<?php
declare(strict_types=1);
namespace MyScoutee;
use Firebase\JWT\JWT;
use Firebase\JWT\JWK;
use MongoDB\BSON\UTCDateTime;
use MongoDB\Operation\FindOneAndUpdate;
use MongoDB\Driver\Exception\BulkWriteException;

function accountFlag(string $key, bool $fallback): bool
{
    $value = getenv($key);
    return $value === false ? $fallback : strtolower($value) === "true";
}
function operatorPassword(Context $ctx, string $email, string $raw): void
{
    $secure =
        $ctx->connection->transport === "ssl" ||
        strtolower(trim(explode(",", $ctx->request->header("x-forwarded-proto", ""))[0])) === "https";
    if (!$secure && !accountFlag("OPERATOR_BOOTSTRAP_ALLOW_INSECURE", getenv("SPRING_PROFILES_ACTIVE") !== "prod")) {
        reject(426);
    }
    $expected = getenv("OPERATOR_BOOTSTRAP_PASSWORD_SHA256") ?: "";
    if (
        $email !== strtolower(trim(getenv("OPERATOR_USER") ?: "")) ||
        $email !== strtolower(trim(getenv("OPERATOR_BOOTSTRAP_EMAIL") ?: "")) ||
        !preg_match('/^operator-[a-f0-9]{24}@deployment\.invalid$/D', $email) ||
        !preg_match('/^[a-f0-9]{64}$/D', $expected)
    ) {
        reject(404);
    }
    if (trim($raw) === "") {
        reject(401);
    }
    $key = "login:bootstrap:" . hash("sha256", $email . ":" . $expected);
    $redis = $ctx->server->redis;
    if ((int) $redis->get($key) >= 5) {
        reject(429);
    }
    if (!hash_equals($expected, hash("sha256", $raw))) {
        if (!$redis->multi()) throw new \RedisException("Login counter unavailable");
        try {
            $redis->incr($key);
            $redis->expire($key, 60, "NX");
        } catch (\Throwable $error) {
            $redis->discard();
            throw $error;
        }
        $result = $redis->exec();
        if ($result === false || $result[0] === false) throw new \RedisException("Login counter unavailable");
        if ($result[0] > 5) reject(429);
        reject(401);
    }
    $redis->del($key);
}

function firebaseProof(Context $ctx): object
{
    $header = $ctx->request->header("authorization", "");
    if (!str_starts_with(strtolower($header), "bearer ") || strlen($header) > 16384) {
        reject(401);
    }
    $doc = $ctx->db->deploymentConfigurations->findOne(
        ["_id" => "deployment-configuration"],
        ["projection" => ["firebase" => 1]],
    );
    $config = $doc["firebase"] ?? [];
    $prod = getenv("SPRING_PROFILES_ACTIVE") === "prod";
    try {
        if (($config["active"] ?? false) === true) {
            $credentials = json_decode(
                unseal("firebase-authentication-credential", $config["authenticationCredentialEnvelope"] ?? null),
                true,
                64,
                JSON_THROW_ON_ERROR,
            );
            $project = text($config, "projectId");
            if (($credentials["project_id"] ?? "") !== $project) {
                reject(401);
            }
        } elseif (accountFlag("FIREBASE_ENABLED", $prod)) {
            $path =
                getenv("FIREBASE_SERVICE_ACCOUNT_PATH") ?:
                ($prod
                    ? "/run/secrets/firebase-service-account.json"
                    : "../../secrets/firebase-service-account.json");
            $project = text(json_decode(@file_get_contents($path) ?: "", true, 64, JSON_THROW_ON_ERROR), "project_id");
        }
        if (empty($project)) {
            reject(401);
        }
        static $expires = 0,
            $keys = [];
        if (time() >= $expires) {
            $request = curl_init(
                "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
            );
            curl_setopt_array($request, [
                CURLOPT_TIMEOUT => 5,
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_FAILONERROR => true,
            ]);
            $keys = JWK::parseKeySet(json_decode(curl_exec($request) ?: "", true, 64, JSON_THROW_ON_ERROR), "RS256");
            $expires = time() + 900;
        }
        $c = JWT::decode(trim(substr($header, 7)), $keys, $meta);
        $ts = time();
        if (
            ($meta->alg ?? "") !== "RS256" ||
            !is_string($c->sub ?? null) ||
            $c->sub === "" ||
            strlen($c->sub) > 128 ||
            ($c->aud ?? null) !== $project ||
            ($c->iss ?? null) !== "https://securetoken.google.com/" . $project ||
            ($c->exp ?? 0) <= $ts ||
            ($c->iat ?? 0) <= 0 ||
            $c->iat > $ts ||
            ($c->auth_time ?? 0) > $ts
        ) {
            reject(401);
        }
        return $c;
    } catch (\Throwable) {
        reject(401);
    }
}

function accountInitials(string $name): string
{
    $words = preg_split("/[^a-zA-Z0-9]+/", explode("@", $name)[0], -1, PREG_SPLIT_NO_EMPTY);
    return strtoupper(!$words ? "U" : (count($words) === 1 ? substr($words[0], 0, 2) : $words[0][0] . $words[1][0]));
}
function newAccount(string $id, string $email, string $name, bool $operator): array
{
    $zeros = fn(string $s) => array_fill_keys(explode(" ", $s), 0);
    $activities = $zeros(
        "game chats invitations events hosting cars accommodation supplies tickets contacts feedback adminJobs adminMetrics notifications",
    );
    $activities["chat"] = $zeros("all event subEvent group service appSupport groupSupport contacts campaign cases");
    $activities["chat"]["supportCases"] = $zeros("pending warned picked solved blocked all");
    $activities["event"] = $zeros("all active pending invitations hosting drafts trash watchlist");
    $activities["asset"] = $zeros(
        "cars accommodation supplies tickets carsPending accommodationPending suppliesPending",
    );
    $activities["feedbackCounts"] = $zeros("ownEvents pending feedbacked removed");
    $user = [
        "syncKey" => uuid(),
        "userId" => $id,
        "email" => $email,
        "name" => $name,
        "initials" => accountInitials($name ?: $email),
        "gender" => "",
        "status" => "A",
        "profileFormVersion" => 0,
        "completion" => 0,
        "operator" => $operator,
        "activities" => $activities,
    ];
    return $operator
        ? [
                "name" => $name ?: "Operator",
                "profileStatus" => "public",
                "hostTier" => "Operator",
                "statusText" => "Operator workspace",
            ] + $user
        : $user + ["profileStatus" => "onboarding", "deletedAtIso" => now()];
}
function loginProof(Context $ctx, array $data): ?array
{
    if (strlen(mb_convert_encoding(text($data, "provider"), "UTF-16LE", "UTF-8")) > 2 * 32) {
        reject(400);
    }
    $password = isset($data["email"]) || isset($data["password"]);
    if ($ctx->demo) {
        if ($password) {
            reject(400);
        }
        return null;
    }
    $name = "";
    $fields = [];
    $verified = false;
    if ($password) {
        $email = strtolower(text($data, "email"));
        $raw = $data["password"] ?? "";
        if (
            !is_string($raw) ||
            strlen(mb_convert_encoding($raw, "UTF-16LE", "UTF-8")) > 2 * 512 ||
            strlen(mb_convert_encoding($email, "UTF-16LE", "UTF-8")) > 2 * 254 ||
            ($email && !preg_match('/^[^\s@]+@[^\s@]+$/D', $email))
        ) {
            reject(400);
        }
        operatorPassword($ctx, $email, $raw);
        $provider = "password";
    } else {
        $c = firebaseProof($ctx);
        $email = strtolower(trim($c->email ?? "") ?: $c->sub . "@firebase.local");
        $name = trim($c->name ?? "");
        $verified = ($c->email_verified ?? false) === true;
        foreach (["facebook", "google"] as $k) {
            $v = $c->firebase->identities->{$k . ".com"}[0] ?? null;
            if (is_string($v) && $v !== "") {
                $fields[$k . "Id"] = $v;
            }
        }
        $fields["firebaseUid"] = $c->sub;
        $provider = isset($fields["googleId"]) ? "google" : (isset($fields["facebookId"]) ? "facebook" : "firebase");
    }
    $id = uuid($email);
    $cfg = catalog($ctx)->settings();
    $operator = in_array($email, array_map("trim", explode(",", strtolower(getenv("OPERATOR_USER") ?: ""))), true);
    $admin = ($cfg["adminAccessEnabled"] ?? false) && in_array($email, $cfg["adminEmails"] ?? [], true);
    if (($admin || $operator) && !$password && !$verified) {
        reject(401);
    }
    $match = [["email" => $email], ["userId" => $id]];
    foreach ($fields as $k => $v) {
        $match[] = [$k => $v];
    }
    if ($admin) {
        $match[] = ["userId" => $email];
    }
    $users = $ctx->db->users;
    $matches = $users->find(['$or' => $match], ["limit" => 2])->toArray();
    if (count($matches) > 1) {
        reject(401);
    }
    $u = $matches[0] ?? null;
    if (!$u) {
        $u = newAccount($id, $email, $name, $operator) + $fields;
        try {
            $u["_id"] = $users->insertOne($u)->getInsertedId();
        } catch (BulkWriteException $error) {
            if ($error->getCode() !== 11000) {
                throw $error;
            }
            $u = $users->findOne(["userId" => $id, "email" => $email]);
            if (!$u) {
                reject(401);
            }
        }
    }
    if ($password) {
        $fields = [
            "operator" => true,
            "hostTier" => "Operator",
            "statusText" => "Operator workspace",
            "status" => "A",
            "profileStatus" => "public",
            "name" => text($u, "name") ?: "Operator",
            "initials" => text($u, "initials") ?: accountInitials($email),
        ];
    } else {
        $fields["email"] = $email;
    }
    $update = [];
    foreach ($fields as $key => $v) {
        if (($u[$key] ?? null) !== $v) {
            $update['$set'][$key] = $v;
        }
    }
    if ($password && !empty($u["deletedAtIso"])) {
        $update['$unset'] = ["deletedAtIso" => ""];
    }
    if ($update) {
        $u = $users->findOneAndUpdate(["_id" => $u["_id"]], $update, [
            "returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER,
        ]);
    }
    return ["user" => $u, "provider" => $provider, "verified" => $verified];
}
function issueSession(Context $ctx, array $proof, string $sid): array
{
    $u = $proof["user"];
    $id = $u["userId"];
    $encode = fn($s) => rtrim(strtr(base64_encode($s), "+/", "-_"), "=");
    $token = $encode($id) . "." . $encode($sid) . "." . bin2hex(random_bytes(32));
    $expires = new \DateTimeImmutable("+8 hours", new \DateTimeZone("UTC"));
    $fields = [
        'activeSessions.$.accessTokenHash' => hash("sha256", $token),
        'activeSessions.$.accessTokenExpiresAt' => new UTCDateTime($expires),
        'activeSessions.$.emailVerified' => $proof["verified"],
    ];
    if (
        !$ctx->db->userSessionStates
            ->updateOne(["_id" => $id, "activeSessions.sessionId" => $sid], ['$set' => $fields])
            ->getMatchedCount()
    ) {
        reject(401);
    }
    $email = text($u, "email");
    $name = text($u, "name") ?: $email ?: $id;
    $image = null;
    foreach ($u["images"] ?? [] as $v) {
        if (is_string($v) && trim($v) !== "") {
            $image = $v;
            break;
        }
    }
    return [
        "accessToken" => $token,
        "sessionId" => $sid,
        "expiresAt" => $expires->format("Y-m-d\TH:i:s.v\Z"),
        "profile" => [
            "id" => $id,
            "name" => $name,
            "email" => $email,
            "initials" => text($u, "initials") ?: mb_strtoupper(mb_substr($name, 0, 1)),
            "imageUrl" => $image,
        ],
    ];
}
