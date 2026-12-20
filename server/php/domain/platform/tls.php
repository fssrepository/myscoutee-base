<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Response;

function readTls(string $path): ?array
{
    if (!is_file($path) || is_link($path)) {
        return null;
    }
    $raw = @file_get_contents($path, false, null, 0, 262145);
    if ($raw === false || strlen($raw) > 262144 || !is_array($data = json_decode($raw, true))) {
        reject(503);
    }
    return $data;
}
function tlsView(?array $data, bool $enabled): array
{
    return [
        "capability" => $enabled ? "AVAILABLE" : "BACKEND_UNAVAILABLE",
        "unavailableReason" => $enabled ? null : "operator.configuration.tls.backend.unavailable",
        "enabled" => !empty($data["enabled"]),
        "mode" => text($data, "mode") ?: "AUTOMATIC",
        "autoRenew" => $data["autoRenew"] ?? $enabled,
        "domain" => strtolower(text($data, "domain")),
        "contactEmail" => strtolower(text($data, "contactEmail")),
        "certificateConfigured" => !empty($data["certificateConfigured"]),
        "certificateIssuer" => text($data, "certificateIssuer") ?: null,
        "certificateExpiresAt" => text($data, "certificateExpiresAt") ?: null,
        "updatedAt" => text($data, "updatedAt") ?: null,
    ];
}
function queuedTls(string $job): array
{
    return [
        "jobId" => $job,
        "phase" => "QUEUED",
        "percent" => 0,
        "updatedAt" => now(),
        "message" => "operator.configuration.tls.job.queued",
        "configuration" => null,
    ];
}
function postTls(string $root, array $data, string $actor, string $action): Response
{
    $config = strings($data, "mode domain contactEmail certificate privateKey") + [
        "enabled" => ($data["enabled"] ?? false) === true,
        "autoRenew" => ($data["autoRenew"] ?? false) === true,
    ];
    $domain = strtolower($config["domain"]);
    $email = $config["contactEmail"];
    $enabled = $config["enabled"];
    $cert = $config["certificate"];
    $key = $config["privateKey"];
    if (
        $actor === "" ||
        strpbrk($actor, "\r\n") !== false ||
        mb_strlen($actor) > 160 ||
        mb_strlen($domain) > 253 ||
        mb_strlen($email) > 254 ||
        max(mb_strlen($cert), mb_strlen($key)) > 131072 ||
        ($action !== "APPLY" && !$enabled) ||
        ($enabled &&
            !preg_match('/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/D', $domain))
    ) {
        reject(400);
    }
    if ($config["mode"] === "AUTOMATIC") {
        if ($enabled && !str_contains($email, "@")) {
            reject(400);
        }
    } else {
        if ($config["autoRenew"] || ($cert === "") !== ($key === "")) {
            reject(400);
        }
        if ($enabled && $action !== "TEST_DOMAIN" && $cert === "") {
            $old = tlsView(readTls($root . "/runtime/configuration.json"), true);
            if (!$old["certificateConfigured"] || $old["mode"] !== "MANUAL" || $old["domain"] !== $domain) {
                reject(400);
            }
        }
    }
    $id = "tls_" . bin2hex(random_bytes(16));
    $job = queuedTls($id);
    $payload = json_encode(
        [
            "schemaVersion" => 1,
            "jobId" => $id,
            "action" => $action,
            "requestedAt" => $job["updatedAt"],
            "requestedBy" => $actor,
            "configuration" => $config,
        ],
        JSON_THROW_ON_ERROR,
    );
    $dir = $root . "/inbox/requests";
    if (!is_dir($dir) || is_link($dir)) {
        reject(503);
    }
    $tmp = "$dir/.$id.tmp";
    $old = umask(0077);
    try {
        $fp = @fopen($tmp, "xb");
    } finally {
        umask($old);
    }
    if (!$fp) {
        reject(503);
    }
    try {
        try {
            if (fwrite($fp, $payload) !== strlen($payload) || !fsync($fp)) {
                reject(503);
            }
        } finally {
            fclose($fp);
        }
        if (!rename($tmp, "$dir/$id.json")) {
            reject(503);
        }
    } finally {
        if (is_file($tmp)) {
            unlink($tmp);
        }
    }
    return json($job, 202);
}
function tlsRequest(Context $ctx, string $job = ""): array|Response
{
    $user = identify($ctx);
    if (!$user["operator"]) {
        reject(403);
    }
    $method = $ctx->request->method();
    $enabled = !$ctx->demo && strtolower(getenv("OPERATOR_TLS_ENABLED") ?: "") === "true";
    $root = getenv("OPERATOR_TLS_STATE_DIR") ?: "/var/lib/myscoutee-template/tls";
    $action = "APPLY";
    if ($method !== "GET") {
        $data = $ctx->body();
        if ($method === "POST") {
            if (
                !in_array($data["kind"] ?? null, ["DOMAIN", "CERTIFICATE"], true) ||
                !is_array($data["configuration"] ?? null)
            ) {
                reject(400);
            }
            $action = "TEST_" . $data["kind"];
            $data = $data["configuration"];
        } elseif (
            !empty($data["contactEmail"]) &&
            !preg_match('/^[^\s@]+@[^\s@]+(?<!\.)$/D', text($data, "contactEmail"))
        ) {
            reject(400);
        }
        if (!in_array($data["mode"] ?? null, ["AUTOMATIC", "MANUAL"], true)) {
            reject(400);
        }
    }
    if (!$enabled && $job === "" && $method === "GET") {
        return tlsView(null, false);
    }
    if (!$enabled || !str_starts_with($root, "/") || dirname($root) === "/") {
        reject(503);
    }
    if ($job !== "") {
        if (!preg_match('/^tls_[a-f0-9]{32}$/D', $job)) {
            reject(400);
        }
        $value = readTls("$root/runtime/jobs/$job/status.json");
        if (!$value) {
            if (is_file("$root/inbox/requests/$job.json")) {
                return queuedTls($job);
            }
            reject(404);
        }
        if (($value["jobId"] ?? null) !== $job) {
            reject(503);
        }
        $result = array_intersect_key($value, queuedTls($job));
        $result["configuration"] = isset($value["configuration"]) ? tlsView($value["configuration"], true) : null;
        return $result;
    }
    if ($method === "GET") {
        return tlsView(readTls($root . "/runtime/configuration.json"), true);
    }
    return postTls($root, $data, $user["userId"], $action);
}
function tls(Server $app): void
{
    $path = "/operator/configuration/tls";
    $app->route("GET", $path, tlsRequest(...));
    $app->route("GET", $path . "/jobs/{job}", tlsRequest(...));
    $app->route("PUT", $path, tlsRequest(...));
    $app->route("POST", $path . "/tests", tlsRequest(...));
}
