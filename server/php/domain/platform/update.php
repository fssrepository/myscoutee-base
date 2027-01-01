<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Operation\FindOneAndUpdate;

function configText(array $data, string $key, int $max): string
{
    $v = $data[$key] ?? "";
    if (!is_string($v) || mb_strlen($v) > $max || preg_match('/\p{Cc}/u', trim($v))) {
        reject(400);
    }
    return trim($v);
}
function configEndpoint(string $value, bool $local = false): string
{
    $uri = parse_url($value);
    if (
        !$uri ||
        empty($uri["host"]) ||
        isset($uri["user"]) ||
        str_contains($value, " ") ||
        str_contains($value, "\\") ||
        ($local && (isset($uri["query"]) || isset($uri["fragment"]) || str_contains($uri["path"] ?? "", "..")))
    ) {
        reject(400);
    }
    $host = strtolower($uri["host"]);
    if (
        ($uri["scheme"] ?? "") !== "https" &&
        !($local && ($uri["scheme"] ?? "") === "http" && in_array($host, ["localhost", "127.0.0.1", "[::1]"], true))
    ) {
        reject(400);
    }
    return $host .
        ":" .
        ($uri["port"] ?? 443) .
        ($uri["path"] ?? "") .
        "?" .
        ($uri["query"] ?? "") .
        "#" .
        ($uri["fragment"] ?? "");
}
function changeFirebase(array $f, array $source): array
{
    $changed = false;
    foreach (
        [
            "projectId" => 160,
            "apiKey" => 256,
            "authDomain" => 253,
            "storageBucket" => 512,
            "messagingSenderId" => 64,
            "appId" => 256,
            "measurementId" => 64,
            "vapidKey" => 512,
        ]
        as $key => $limit
    ) {
        if (!isset($source[$key])) {
            continue;
        }
        $value = configText($source, $key, $limit);
        if ($key === "authDomain" && $value !== "") {
            if (!filter_var($value, FILTER_VALIDATE_DOMAIN, FILTER_FLAG_HOSTNAME)) {
                reject(400);
            }
            $value = strtolower($value);
        }
        if ($key === "projectId") {
            $changed = $changed || ($f[$key] ?? null) !== $value;
            $f[$key] = $value;
        } else {
            $changed = $changed || ($f["publicClient"][$key] ?? null) !== $value;
            $f["publicClient"][$key] = $value;
        }
    }
    foreach (FIREBASE_KINDS as $kind) {
        $raw = $source[$kind . "Credential"] ?? "";
        if (!is_string($raw) || strlen($raw) > 65536) {
            reject(400);
        }
        if (trim($raw) !== "") {
            $f[$kind . "CredentialEnvelope"] = seal("firebase-" . $kind . "-credential", trim($raw));
            $changed = true;
        }
    }
    if ($changed) {
        $f["active"] = false;
        $f["revision"] = ($f["revision"] ?? 0) + 1;
        $f["activatedAt"] = null;
        foreach (FIREBASE_KINDS as $kind) {
            $f[$kind . "TestedAt"] = $f[$kind . "TestedRevision"] = null;
        }
    }
    return $f;
}
function validPrivacyContact(string $owner, string $mail): bool
{
    return ($owner === "") === ($mail === "") && mb_strlen($owner) <= 160 && strlen($mail) <= 254
        && !preg_match('/\p{Cc}/u', $owner . $mail)
        && ($mail === "" || ($mail === mb_strtolower($mail) && preg_match('/\A[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+\z/u', $mail)));
}

function configSocialLinks(array $links, bool $stored = false): array
{
    $social = [];
    $urls = $providers = [];
    foreach ($links as $raw) {
        if (!is_array($raw)) {
            reject(400);
        }
        $item = [];
        foreach (["provider" => 32, "label" => 80, "url" => 2048, "icon" => 64, "handle" => 80] as $k => $max) {
            $value = configText($raw, $k, $max);
            $item[$k] = $value === "" ? null : $value;
        }
        if (!isset($item["provider"], $item["label"], $item["url"])) {
            reject(400);
        }
        $item["provider"] = strtolower($item["provider"]);
        if (!preg_match('/\A[a-z0-9][a-z0-9._-]*\z/', $item["provider"])) {
            reject(400);
        }
        if (!$stored && in_array($item, $social, true)) {
            continue;
        }
        $url = configEndpoint($item["url"]);
        if ($stored) {
            $url = $item["url"];
        }
        if (isset($urls[$url]) || isset($providers[$item["provider"]])) {
            reject(400);
        }
        $urls[$url] = $providers[$item["provider"]] = true;
        $social[] = $item;
    }
    return $social;
}

function updateConfiguration(Context $ctx, array $doc): array
{
    $data = $ctx->body();
    $admins = $data["adminEmails"] ?? null;
    $links = $data["socialLinks"] ?? null;
    $b = $data["branding"] ?? null;
    if (
        !is_array($admins) ||
        !array_is_list($admins) ||
        count($admins) > 32 ||
        !is_array($links) ||
        !array_is_list($links) ||
        count($links) > 12 ||
        !is_array($b)
    ) {
        reject(400);
    }
    $emails = [];
    foreach ($admins as $v) {
        if (!is_string($v) || strlen($v) > 254 || !preg_match('/^[^\s@]+@[^\s@]+$/D', trim($v))) {
            reject(400);
        }
        $emails[] = strtolower(trim($v));
    }
    $emails = array_values(array_unique($emails));
    $social = configSocialLinks($links);
    $name = configText($b, "productName", 80);
    $index = $b["logoCharacterIndex"] ?? 0;
    $logo = configText($b, "logoUrl", 2048);
    if (
        !$name ||
        !is_int($index) ||
        $index < -1 ||
        $index >= mb_strlen($name) ||
        !isset($b["logoUrl"]) ||
        mb_strlen(text($b, "homeLabel")) > 120
    ) {
        reject(400);
    }
    if (
        !in_array($logo, ["", "assets/logo/heart.webp", "assets/logo/heart.png"], true) &&
        !preg_match('~^/media/public\?(?:[^ #\\\\]*&)?key=[^ #\\\\]+$~D', $logo)
    ) {
        reject(400);
    }
    $branding = array_replace($doc["branding"], [
        "productName" => $name,
        "logoCharacterIndex" => $index,
        "logoUrl" => $logo,
        "revision" => $doc["branding"]["revision"] + 1,
    ]);
    $changes = ["branding" => $branding, "socialLinks" => $social, "updatedAt" => now()];
    foreach (["privacyContact", "integration", "firebase"] as $k) {
        if (isset($data[$k]) && !is_array($data[$k])) {
            reject(400);
        }
    }
    if (isset($data["privacyContact"])) {
        $owner = configText($data["privacyContact"], "dataControllerName", 160);
        $mail = mb_strtolower(configText($data["privacyContact"], "privacyContactEmail", 254));
        if (!validPrivacyContact($owner, $mail)) {
            reject(400);
        }
        $changes["privacyContact"] = ["dataControllerName" => $owner, "privacyContactEmail" => $mail];
    }
    if (isset($data["integration"])) {
        $v = configText($data["integration"], "publicBaseUrl", 2048);
        if ($v !== "") {
            configEndpoint($v, true);
        }
        $changes["integration"] = ["publicBaseUrl" => rtrim($v, "/")];
    }
    if (isset($data["firebase"])) {
        $changes["firebase"] = changeFirebase($doc["firebase"], $data["firebase"]);
    }
    if (
        !$ctx->db->deploymentConfigurations
            ->updateOne(
                ["_id" => $doc["_id"], "version" => $doc["version"]],
                ['$set' => $changes, '$inc' => ["version" => 1]],
            )
            ->getMatchedCount()
    ) {
        reject(409);
    }
    $settings = $ctx->db->appSettings->findOneAndUpdate(
        ["settingsKey" => "global"],
        ['$set' => ["adminEmails" => $emails, "adminAccessEnabled" => true, "updatedDate" => $changes["updatedAt"]]],
        ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
    );
    if (!$settings) {
        reject(503);
    }
    catalog($ctx)->setSettings($settings);
    return array_replace($doc, $changes);
}
