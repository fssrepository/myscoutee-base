<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Driver\Exception\BulkWriteException;
use Workerman\Protocols\Http\Response;
use GuzzleHttp\Psr7\Uri;
use GuzzleHttp\Psr7\UriResolver;

function mailSettings(Context $ctx): array
{
    if (!identify($ctx)["operator"]) {
        reject(403);
    }
    $rows = $ctx->db->operatorEmailConfigurations;
    $current = $rows->findOne(["_id" => "global"]) ?? [];
    $rev = $current["revision"] ?? 0;
    if ($ctx->request->method() === "PUT") {
        $data = $ctx->body();
        if (($data["expectedRevision"] ?? 0) !== $rev) {
            reject(409);
        }
        $id = text($data, "providerId");
        $email = text($data, "fromEmail");
        $name = text($data, "fromName");
        $key = text($data, "credential");
        if (
            !in_array($id, ["", "sendgrid"], true) ||
            mb_strlen($name) > 100 ||
            mb_strlen($email) > 254 ||
            ($email !== "" && !preg_match('/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/D', $email)) ||
            mb_strlen($key) > 4096 ||
            strpbrk($key, "\r\n") !== false
        ) {
            reject(400);
        }
        $credential =
            !empty($data["clearCredential"]) || $id !== text($current, "providerId")
                ? null
                : $current["credential"] ?? null;
        if ($key !== "") {
            $credential = emailSecret($ctx, "encrypt", ["purpose" => "PROVIDER", "plaintext" => $key]);
        }
        $enabled = ($data["enabled"] ?? false) === true;
        if ($enabled && (!$id || !$email || !$credential)) {
            reject(400);
        }
        $current = [
            "providerId" => $id,
            "fromEmail" => $email,
            "fromName" => $name,
            "credential" => $credential,
            "enabled" => $enabled,
            "updatedAtIso" => now(),
        ];
        try {
            $result = $rows->updateOne(
                ["_id" => "global", "revision" => $rev],
                ['$set' => $current, '$inc' => ["revision" => 1]],
                ["upsert" => $rev === 0],
            );
            if (!$result->getMatchedCount() && !$result->getUpsertedCount()) {
                reject(409);
            }
        } catch (BulkWriteException $error) {
            if ($error->getCode() === 11000) {
                reject(409);
            }
            throw $error;
        }
        $rev++;
    }
    return strings($current, "providerId fromEmail fromName") + [
        "revision" => $rev,
        "enabled" => !empty($current["enabled"]),
        "credentialConfigured" => isset($current["credential"]),
        "availableProviders" => [["id" => "sendgrid", "label" => "SendGrid", "icon" => "mail", "palette" => "blue"]],
    ];
}
function unsubscribePage(Context $ctx): Response
{
    static $template = null;
    $template ??= file_get_contents(dirname(__DIR__, 3) . "/resources/email/unsubscribe.html");
    $lang = language($ctx);
    $nonce = uuid();
    $brand = $ctx->db->deploymentConfigurations->findOne(
        ["_id" => "deployment-configuration"],
        ["projection" => ["branding" => 1]],
    )["branding"];
    $labels = catalog($ctx)->load($lang)["data"];
    $origin =
        getenv("EMAIL_BASE_URL") ?:
        (getenv("SPRING_PROFILES_ACTIVE") === "prod"
            ? "https://localhost"
            : "http://localhost");
    $logo = UriResolver::resolve(new Uri(rtrim($origin, "/") . "/"), new Uri(text($brand, "logoUrl")));
    if (!in_array($logo->getScheme(), ["https", "http"], true)) {
        reject(500);
    }
    $values = ["nonce" => $nonce, "product" => text($brand, "productName"), "lang" => $lang, "logo" => (string) $logo];
    $html = preg_replace_callback(
        "/{{(\w+)}}/",
        fn($m) => htmlspecialchars(
            $values[$m[1]] ?? ($labels["email.unsubscribe." . $m[1]] ?? ""),
            ENT_QUOTES | ENT_SUBSTITUTE,
            "UTF-8",
        ),
        $template,
    );
    return new Response(
        200,
        [
            "Content-Type" => "text/html;charset=UTF-8",
            "Cache-Control" => "no-store",
            "Referrer-Policy" => "no-referrer",
            "Content-Security-Policy" => "default-src 'none'; img-src 'self' https: http:; style-src 'nonce-$nonce'; script-src 'nonce-$nonce'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        ] + HEADERS,
        $html,
    );
}
function unsubscribe(Context $ctx): Response
{
    $token = $ctx->body()["token"] ?? null;
    if (!is_string($token) || !preg_match('/^[a-zA-Z0-9_-]{20,2048}$/D', $token)) {
        reject(400);
    }
    try {
        $env = json_decode(base64_decode(strtr($token, "-_", "+/"), true) ?: "", true);
        if (!is_array($env)) {
            reject(400);
        }
        $ticket = json_decode(emailSecret($ctx, "decrypt", ["purpose" => "UNSUBSCRIBE", "envelope" => $env]), true);
    } catch (Rejected $err) {
        reject(400);
    }
    $hash = $ticket["recipientHash"] ?? null;
    if (
        !is_string($hash) ||
        !preg_match('/^[a-f0-9]{64}$/D', $hash) ||
        !in_array($ticket["mode"] ?? null, ["DEMO", "REAL"], true)
    ) {
        reject(400);
    }
    $rows = ($ticket["mode"] === "DEMO" ? $ctx->server->demo : $ctx->server->real)->emailUnsubscriptions;
    $filter = ["_id" => $hash];
    $saved = false;
    if (!str_ends_with($ctx->request->path(), "/status")) {
        try {
            $rows->updateOne($filter, ['$setOnInsert' => ["unsubscribedAtIso" => now()]], ["upsert" => true]);
            $saved = true;
        } catch (BulkWriteException $e) {
            if ($e->getCode() !== 11000) {
                throw $e;
            }
        }
    }
    return json(["unsubscribed" => $saved || $rows->findOne($filter, ["projection" => ["_id" => 1]]) !== null], 200, [
        "Cache-Control" => "no-store",
    ]);
}
function mail(Server $app): void
{
    foreach (["GET", "PUT"] as $method) {
        $app->route($method, "/operator/email-configuration", mailSettings(...));
    }
    foreach (["/public/email/unsubscribe", "/api/public/email/unsubscribe"] as $path) {
        $app->route("GET", $path, unsubscribePage(...));
        $app->route("POST", $path, unsubscribe(...));
        $app->route("POST", $path . "/status", unsubscribe(...));
    }
}
