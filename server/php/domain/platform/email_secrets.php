<?php
declare(strict_types=1);
namespace MyScoutee;
use GuzzleHttp\Client;
use Workerman\Protocols\Http\Response;
const EMAIL_SECRET_ROOT = "/_internal/v1/platform/email-secrets/";
function applyEmailSecret(string $operation, array $data): array|string
{
    $purpose = match ($data["purpose"] ?? null) {
        "PROVIDER" => "operator-email-provider",
        "UNSUBSCRIBE" => "email-unsubscribe-v1",
        default => reject(400),
    };
    if ($operation === "encrypt") {
        $plain = $data["plaintext"] ?? null;
        if (!is_string($plain) || !trim($plain) || strlen($plain) > 65536) {
            reject(400);
        }
        return seal($purpose, $plain);
    }
    if (!is_array($data["envelope"] ?? null)) {
        reject(400);
    }
    return unseal($purpose, $data["envelope"]);
}
function emailSecrets(Server $app): void
{
    if (getenv("MYSCOUTEE_ASSEMBLY") !== "identity") {
        return;
    }
    foreach (["encrypt", "decrypt"] as $operation) {
        $app->route("POST", EMAIL_SECRET_ROOT . $operation, function (Context $ctx) use ($operation): Response {
            $token = getenv("MYSCOUTEE_REMOTE_EMAIL_SECRETS_COMMAND_TOKEN");
            $req = $ctx->request;
            if (!$token || !hash_equals("Bearer " . $token, $req->header("authorization", ""))) {
                reject(401);
            }
            if (!in_array($req->header("x-myscoutee-session-mode"), ["REAL", "DEMO"], true)) {
                reject(400);
            }
            if (strlen($req->rawBody()) > 1048576) {
                reject(413);
            }
            return json(["resolved" => true, "value" => applyEmailSecret($operation, $ctx->body())], 200, [
                "Cache-Control" => "no-store",
            ]);
        });
    }
}
function emailSecret(Context $ctx, string $operation, array $data): array|string
{
    if ((getenv("MYSCOUTEE_ASSEMBLY") ?: "monolith") === "monolith") {
        return applyEmailSecret($operation, $data);
    }
    $url = rtrim((string) getenv("MYSCOUTEE_REMOTE_EMAIL_SECRETS_URL"), "/");
    $token = getenv("MYSCOUTEE_REMOTE_EMAIL_SECRETS_COMMAND_TOKEN");
    $allow = getenv("MYSCOUTEE_REMOTE_EMAIL_SECRETS_ALLOW_INSECURE_HTTP") === "true";
    if (
        !$token ||
        !preg_match('~^https?://[A-Za-z0-9._-]+(?::\d+)?$~D', $url) ||
        (!$allow && !str_starts_with($url, "https://"))
    ) {
        reject(503);
    }
    try {
        $response = new Client()->post($url . EMAIL_SECRET_ROOT . $operation, [
            "timeout" => 5,
            "connect_timeout" => 3,
            "allow_redirects" => false,
            "proxy" => "",
            "headers" => [
                "Authorization" => "Bearer " . $token,
                "X-MyScoutee-Session-Mode" => $ctx->demo ? "DEMO" : "REAL",
            ],
            "json" => $data,
        ]);
        $result = json_decode($response->getBody()->read(1048577), true);
        if (
            $response->getStatusCode() === 200 &&
            ($result["resolved"] ?? null) === true &&
            ($operation === "encrypt" ? is_array($result["value"] ?? null) : is_string($result["value"] ?? null))
        ) {
            return $result["value"];
        }
    } catch (\GuzzleHttp\Exception\GuzzleException) {
    }
    reject(503);
}
