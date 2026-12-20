<?php
declare(strict_types=1);
namespace MyScoutee;
use Firebase\JWT\JWT;
use Firebase\JWT\Key;
use GuzzleHttp\Client;
use Workerman\Protocols\Http\Response;

final class Delegation
{
    private const PREFIX = "x-myscoutee-authorization-";
    private array $spec;
    private array $clients;
    private Client $http;
    private string $origin;
    private string $token;
    private \OpenSSLAsymmetricKey $public;
    private \OpenSSLAsymmetricKey $private;
    private static function config(string $key): string
    {
        return getenv("MYSCOUTEE_DELEGATION_" . $key) ?: "";
    }
    private static function pem(string $kind): string
    {
        return "-----BEGIN $kind KEY-----\n" .
            chunk_split(self::config($kind . "_KEY"), 64, "\n") .
            "-----END $kind KEY-----\n";
    }
    public function __construct(private string $assembly)
    {
        $this->spec = json_decode(
            file_get_contents(dirname(__DIR__, 3) . "/resources/accounts/delegation.json"),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
        $this->public = openssl_pkey_get_public(self::pem("PUBLIC"));
        $details = openssl_pkey_get_details($this->public);
        if ($details["type"] !== OPENSSL_KEYTYPE_RSA || $details["bits"] < 2048) {
            throw new \RuntimeException("Invalid delegation key");
        }
        if ($assembly === "identity") {
            $this->clients = json_decode(self::config("CLIENTS_JSON"), true, flags: JSON_THROW_ON_ERROR);
            $this->private = openssl_pkey_get_private(self::pem("PRIVATE"));
            if (openssl_pkey_get_details($this->private)["key"] !== $details["key"]) {
                throw new \RuntimeException("Mismatched delegation key");
            }
        } else {
            $this->origin = rtrim(self::config("URL"), "/");
            $url = parse_url($this->origin);
            $this->token = self::config("CLIENT_TOKEN");
            if (
                empty($url["host"]) ||
                array_intersect(["user", "pass", "path", "query", "fragment"], array_keys($url)) ||
                ($url["scheme"] !== "https" &&
                    !($url["scheme"] === "http" && self::config("ALLOW_INSECURE_HTTP") === "true")) ||
                !$this->token
            ) {
                throw new \RuntimeException("Invalid delegation service");
            }
            $this->http = new Client([
                "allow_redirects" => false,
                "proxy" => "",
                "http_errors" => false,
                "timeout" => 3,
                "connect_timeout" => 1,
                "cookies" => false,
            ]);
        }
    }
    private function isPublic(string $path, string $method): bool
    {
        return in_array($path, $this->spec["publicActions"], true) ||
            (in_array($method, ["GET", "HEAD"], true) && in_array($path, $this->spec["publicReads"], true));
    }
    private function issue(Context $ctx, string $uri): Response
    {
        $r = $ctx->request;
        [$client, $nonce, $method, $peer, $token] = array_map(fn($k) => $r->header(self::PREFIX . $k, ""), [
            "client",
            "nonce",
            "method",
            "peer",
            "token",
        ]);
        $policy = $this->clients[$client] ?? [];
        $audience = "assembly:public:" . $client;
        $path = $r->path();
        if (
            $r->method() !== "POST" ||
            !$token ||
            !hash_equals($policy["token"] ?? "", $token) ||
            !in_array($audience, $policy["audiences"] ?? [], true) ||
            !in_array($method, ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"], true) ||
            !filter_var($peer, FILTER_VALIDATE_IP) ||
            !preg_match('/^[A-Za-z0-9_-]{43}$/D', $nonce) ||
            !array_filter(
                $this->spec["services"][$client] ?? [],
                fn($s) => $path === $s || str_starts_with($path, $s . "/"),
            )
        ) {
            reject(401);
        }
        $mode = $ctx->demo ? "DEMO" : "REAL";
        $actor = null;
        $mediaUserId = null;
        if ($path === "/media/private") {
            [, $u] = mediaViewer($ctx);
            $mediaUserId = $u["userId"];
            $mode = str_starts_with($r->cookie(MEDIA_COOKIE, ""), "demo.") ? "DEMO" : "REAL";
        } elseif (!$this->isPublic($path, $method)) {
            $u = identify($ctx);
            $now = time();
            $actor = JWT::encode(
                [
                    "iss" => $this->spec["issuer"],
                    "sub" => $u["userId"],
                    "aud" => [$audience],
                    "iat" => $now,
                    "nbf" => $now,
                    "exp" => $now + 30,
                    "jti" => uuid(),
                    "account" => text($u, "accountUserId"),
                    "workspace" => text($u, "workspaceGroupId"),
                    "account_present" => is_string($u["accountUserId"] ?? null),
                    "workspace_present" => is_string($u["workspaceGroupId"] ?? null),
                    "email" => text($u, "email"),
                    "authority_version" => 1,
                    "authorities" => array_values(
                        array_filter([!empty($u["admin"]) ? "A" : null, !empty($u["operator"]) ? "O" : null]),
                    ),
                    "mode" => $mode,
                    "method" => $method,
                    "path" => $uri,
                    "body_sha256" => hash("sha256", $nonce),
                ],
                $this->private,
                "RS256",
            );
        }
        return json(compact("actor", "mode", "mediaUserId"), 200, ["Cache-Control" => "no-store"]);
    }
    public function authorize(Context $ctx): ?Response
    {
        $r = $ctx->request;
        $path = $r->path();
        if ($path === "/health" || str_starts_with($path, "/_internal/")) {
            return null;
        }
        $uri = $r->uri();
        if (
            strlen($uri) > 4096 ||
            !str_starts_with($uri, "/") ||
            str_starts_with($uri, "//") ||
            preg_match('/[\x00-\x20#\\\\\x7f]/', $uri)
        ) {
            reject(400);
        }
        if ($this->assembly === "identity") {
            foreach ($r->header() as $key => $v) {
                if (str_starts_with($key, self::PREFIX)) {
                    return $this->issue($ctx, $uri);
                }
            }
            return null;
        }
        $method = $r->method();
        $nonce = JWT::urlsafeB64Encode(random_bytes(32));
        $headers = array_intersect_key($r->header(), array_flip($this->spec["headers"]));
        if (strtolower($r->header("upgrade", "")) === "websocket") {
            foreach (
                ["x-demo-user-id" => "userId", "x-app-session-id" => "sessionId", "authorization" => "token"]
                as $k => $q
            ) {
                if (!isset($headers[$k]) && text($ctx->query, $q)) {
                    $headers[$k] = ($k === "authorization" ? "Bearer " : "") . text($ctx->query, $q);
                }
            }
        }
        if (strlen(implode("", $headers)) > 32768) {
            reject(400);
        }
        foreach (
            [
                "nonce" => $nonce,
                "method" => $method,
                "token" => $this->token,
                "client" => $this->assembly,
                "peer" => $ctx->connection->getRemoteIp(),
            ]
            as $k => $v
        ) {
            $headers[self::PREFIX . $k] = $v;
        }
        try {
            $response = $this->http->post($this->origin . $uri, ["headers" => $headers]);
            $status = $response->getStatusCode();
            if ($status !== 200) {
                reject(in_array($status, [401, 403], true) ? $status : 503);
            }
            $data = json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
            $mode = $data["mode"] ?? "";
            if ($path === "/media/private") {
                $demo = str_starts_with($r->cookie(MEDIA_COOKIE, ""), "demo.");
                if (empty($data["mediaUserId"]) || $mode !== ($demo ? "DEMO" : "REAL")) {
                    reject(401);
                }
                $db = $demo ? $ctx->server->demo : $ctx->server->real;
                $ctx->mediaActor = mediaProfile($ctx, $db, $data["mediaUserId"]);
                return null;
            }
            if ($mode !== ($ctx->demo ? "DEMO" : "REAL")) {
                reject(403);
            }
            if ($this->isPublic($path, $method)) {
                return null;
            }
            $c = JWT::decode($data["actor"], new Key($this->public, "RS256"));
            if (
                $c->iss !== $this->spec["issuer"] ||
                $c->aud !== ["assembly:public:" . $this->assembly] ||
                empty($c->jti) ||
                empty($c->sub) ||
                empty($c->nbf) ||
                empty($c->iat) ||
                $c->iat > time() + 2 ||
                empty($c->exp) ||
                $c->exp - $c->iat > 30 ||
                $c->authority_version !== 1 ||
                $c->mode !== $mode ||
                $c->method !== $method ||
                $c->path !== $uri ||
                $c->body_sha256 !== hash("sha256", $nonce)
            ) {
                reject(503);
            }
        } catch (Rejected $e) {
            throw $e;
        } catch (\Throwable) {
            reject(503);
        }
        $user = ["userId" => $c->sub, "email" => $c->email];
        if ($c->account_present) {
            $user["accountUserId"] = $c->account;
        }
        if ($c->workspace_present) {
            $user["workspaceGroupId"] = $c->workspace;
        }
        $fields = match (true) {
            $path === "/activities/chats/devices" => "devices",
            str_starts_with($path, "/activities/chats") => "chats",
            in_array($path, ["/notifications", "/notifications/sync"], true) => "notifications",
            default => null,
        };
        if ($fields) {
            $profile = $ctx->db->users->findOne(
                ["userId" => $c->sub],
                ["projection" => $this->spec["profileFields"][$fields]],
            );
            if ($profile === null) {
                reject(401);
            }
            $user += $profile;
        }
        $user["admin"] = in_array("A", $c->authorities, true);
        $user["operator"] = in_array("O", $c->authorities, true);
        $ctx->delegated = $user;
        return null;
    }
}
