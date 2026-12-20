<?php
declare(strict_types=1);
namespace MyScoutee;
use Aws\S3\S3Client;
use Aws\Exception\AwsException;
use MongoDB\Database;
use Workerman\Protocols\Http\Response;
require_once __DIR__ . "/images.php";

const PUBLIC_KEYS = [
    "public/demo/",
    "public/branding/",
    "images/demo-profiles/",
    "images/demo-assets/",
    "images/demo-events/",
    "images/system/",
    "payment-cards/",
    "seeded-help/",
];
const ACCEPTED_MEDIA = [
    "images" => ["image/jpeg", "image/png", "image/webp", "image/gif"],
    "documents" => [
        "application/pdf",
        "text/plain",
        "text/csv",
        "application/msword",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.oasis.opendocument.text",
        "application/vnd.oasis.opendocument.spreadsheet",
    ],
    "audio" => ["audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/webm", "audio/wav", "audio/x-wav"],
];
const MAX_FILE_BYTES = 10485760;

function storage(): S3Client
{
    static $client;
    if ($client) {
        return $client;
    }
    $prod = getenv("SPRING_PROFILES_ACTIVE") === "prod";
    $fallback = $prod ? "" : "minioadmin";
    $key = getenv("MEDIA_OBJECT_STORE_ACCESS_KEY") ?: getenv("MINIO_ROOT_USER") ?: $fallback;
    $secret = getenv("MEDIA_OBJECT_STORE_SECRET_KEY") ?: getenv("MINIO_ROOT_PASSWORD") ?: $fallback;
    if (!$key || !$secret || strtolower(getenv("MEDIA_ENABLED") ?: "") === "false") {
        reject(503);
    }
    return $client = new S3Client([
        "version" => "latest",
        "region" => getenv("MEDIA_OBJECT_STORE_REGION") ?: "eu-central-1",
        "endpoint" => getenv("MEDIA_OBJECT_STORE_ENDPOINT") ?: ($prod ? "http://minio:9000" : "http://localhost:9000"),
        "use_path_style_endpoint" => strtolower(getenv("MEDIA_OBJECT_STORE_PATH_STYLE") ?: "true") !== "false",
        "credentials" => ["key" => $key, "secret" => $secret],
    ]);
}
function objectLocation(string $key): array
{
    return ["Bucket" => getenv("MEDIA_BUCKET") ?: "myscoutee-media", "Key" => $key];
}
function mediaSegment(string $s): string
{
    return trim(preg_replace("/[^a-zA-Z0-9._-]+/", "-", trim($s)), "-");
}
function publicKey(string $key): bool
{
    foreach (PUBLIC_KEYS as $prefix) {
        if (str_starts_with($key, $prefix)) {
            return true;
        }
    }
    return false;
}
function encodedKey(string $key): string
{
    return str_replace("%2F", "/", rawurlencode($key));
}
function mediaUrl(string $key): string
{
    return (publicKey($key) ? "/media/public?key=" : "/api/media/private?key=") . encodedKey($key);
}
function validateKey(string $key): void
{
    if (
        trim($key) === "" ||
        strlen($key) > 2048 ||
        preg_match('/[\x00-\x1f\x7f\\\\]/', $key) ||
        array_intersect(explode("/", $key), ["", ".", ".."])
    ) {
        reject(400);
    }
}

function visibleMedia(Database $db, array $u, string $key): bool
{
    if (publicKey($key)) {
        return true;
    }
    $parts = explode("/", preg_replace("#^private/#", "", $key));
    if (count($parts) < 4 || !isset(ACCEPTED_MEDIA[$parts[0]])) {
        return false;
    }
    [$kind, $owner, $entity] = $parts;
    $uid = $u["userId"];
    if (mediaSegment($uid) === $owner) {
        return true;
    }
    if ($kind === "images" && ($entity === $owner || $entity === "profile-onboarding")) {
        $row = $db->users->findOne(["userId" => $owner], ["projection" => ["profileStatus" => 1]]);
        $status = strtolower(text($row, "profileStatus"));
        if ($status !== "friends only") {
            return $status === "public";
        }
        [$a, $b] = strcmp($owner, $uid) <= 0 ? [$owner, $uid] : [$uid, $owner];
        return (bool) $db->userFriendships->findOne(
            ["_id" => strlen(mb_convert_encoding($a, "UTF-16LE", "UTF-8")) / 2 . ":" . $a . $b],
            ["projection" => ["_id" => 1]],
        );
    }
    $keys = [$key];
    if ($kind === "images") {
        foreach (["original", "small.webp", "medium.webp", "large.webp"] as $v) {
            $keys[] = dirname($key) . "/" . $v;
        }
    }
    $refs = [];
    foreach (array_unique($keys) as $k) {
        foreach (
            ["/api/media/private?key=", "/media/private?key=", "/media/public?key=", "/api/media/public?key="]
            as $p
        ) {
            $refs[] = $p . encodedKey($k);
        }
    }
    $match = [
        "deletedAtIso" => ['$in' => ["", null]],
        '$or' => [["attachments.url" => ['$in' => $refs]], ["attachments.previewUrl" => ['$in' => $refs]]],
    ];
    $seen = [];
    foreach ($db->chatMessages->find($match, ["projection" => ["chatId" => 1]]) as $row) {
        $id = text($row, "chatId");
        if (!$id || isset($seen[$id])) {
            continue;
        }
        $seen[$id] = true;
        try {
            requireChat($db, $u, $id);
            return true;
        } catch (Rejected $e) {
            if ($e->getCode() !== 404) {
                throw $e;
            }
        }
    }
    return false;
}
function readMedia(Context $ctx): Response
{
    $private = str_ends_with($ctx->request->path(), "/private");
    if ($private) {
        [$db, $u] = mediaViewer($ctx);
    }
    $key = $ctx->query["key"] ?? "";
    if (!is_string($key)) {
        reject(400);
    }
    validateKey($key);
    if (!$private && !publicKey($key)) {
        return new Response(307, ["Location" => mediaUrl($key)] + HEADERS);
    }
    if ($private && !visibleMedia($db, $u, $key)) {
        reject(403);
    }
    if ($private) {
        requirePermission($db, "media.read", $u["userId"], $u["userId"], $key, ["actorCanReadMedia" => true]);
    }
    try {
        $object = storage()->getObject(objectLocation($key));
    } catch (AwsException $e) {
        reject($e->getStatusCode() === 404 ? 404 : 503);
    }
    $headers = [
        "Content-Type" => $object["ContentType"] ?? "application/octet-stream",
        "Cache-Control" => $private ? "no-store, private" : "max-age=31536000, public",
    ];
    if (str_starts_with($key, "private/documents/")) {
        $headers["Content-Disposition"] = "attachment";
    }
    return new Response(200, $headers + HEADERS, (string) $object["Body"]);
}
function putMedia(string $key, string $mime, string $data): string
{
    storage()->putObject(objectLocation($key) + ["ContentType" => $mime, "Body" => $data]);
    return mediaUrl($key);
}
function storeMedia(string $prefix, string $kind, string $name, string $mime, string $data): array
{
    if ($kind !== "images") {
        $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
        return [
            "uploaded" => true,
            "url" => putMedia($prefix . (preg_match('/^[a-z0-9]{1,10}$/D', $ext) ? "." . $ext : ""), $mime, $data),
        ];
    }
    $images = ["original" => $data] + convertImages($data, $mime);
    $keys = [];
    $variants = [];
    try {
        foreach ($images as $label => $bytes) {
            $key = $prefix . "/" . $label . ($label === "original" ? "" : ".webp");
            $variants[$label . "Url"] = putMedia($key, $label === "original" ? $mime : "image/webp", $bytes);
            $keys[] = $key;
        }
    } catch (AwsException $e) {
        foreach ($keys as $key) {
            storage()->deleteObject(objectLocation($key));
        }
        throw $e;
    }
    return [
        "uploaded" => true,
        "url" => $variants["largeUrl"],
        "imageUrl" => $variants["largeUrl"],
        "imageSet" => $variants,
    ] + $variants;
}
function uploadMedia(Context $ctx): array
{
    $user = identify($ctx);
    $request = $ctx->request;
    $imported = str_ends_with($request->path(), "/import");
    $kind = $imported ? "images" : basename($request->path());
    if ((int) $request->header("content-length", "0") > MAX_FILE_BYTES) {
        reject(413);
    }
    $fields = $imported ? $ctx->body() : $request->post();
    $owner = text($fields, "ownerId");
    $entity = text($fields, "entityId");
    if (!$owner || ($kind === "documents" && !$entity)) {
        reject(400);
    }
    if ($owner !== $user["userId"] && ($kind === "documents" || !$ctx->demo)) {
        reject(403);
    }
    if ($kind === "documents" || !$ctx->demo) {
        requirePermission(
            $ctx->db,
            $imported ? "user.media.import" : "user.media.upload",
            $user["userId"],
            $owner,
            $owner,
        );
    }
    $namespace = "private";
    if ($kind !== "documents") {
        if ($ctx->demo) {
            $namespace = "public/demo";
        } elseif ($entity === "deployment-branding-logo" && $user["operator"]) {
            $namespace = "public/branding";
        }
    }
    $prefix = implode("/", [
        $namespace,
        $kind,
        mediaSegment($owner),
        mediaSegment($entity) ?: "shared",
        (string) (int) (microtime(true) * 1000) . "-" . uuid(),
    ]);
    validateKey($prefix);
    if ($imported) {
        $file = downloadImage(text($fields, "imageUrl"));
        if (!$file) {
            return ["uploaded" => false] +
                array_fill_keys(explode(" ", "url imageUrl imageSet originalUrl smallUrl mediumUrl largeUrl"), null);
        }
        [$data, $mime] = $file;
        $name = "image";
    } else {
        $file = $request->file(rtrim($kind, "s"));
        if (!$file || !empty($file["error"]) || !is_file($file["tmp_name"])) {
            reject(400);
        }
        $data = file_get_contents($file["tmp_name"]);
        $mime = strtolower(explode(";", $file["type"])[0]);
        $name = $file["name"];
    }
    if (
        $data === false ||
        $data === "" ||
        strlen($data) > MAX_FILE_BYTES ||
        !in_array($mime, ACCEPTED_MEDIA[$kind], true)
    ) {
        reject($kind === "documents" ? 400 : 503);
    }
    try {
        return storeMedia($prefix, $kind, $name, $mime, $data);
    } catch (AwsException) {
        reject(503);
    }
}
function assets(Server $app): void
{
    foreach (["public", "private"] as $kind) {
        $app->route("GET", "/media/" . $kind, readMedia(...));
    }
    foreach (["images", "images/import", "documents", "audio"] as $kind) {
        $app->route("POST", "/media/" . $kind, uploadMedia(...));
    }
}
