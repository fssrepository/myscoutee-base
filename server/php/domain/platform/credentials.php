<?php
declare(strict_types=1);
namespace MyScoutee;

function firebaseEnabled(): bool
{
    $value = getenv("FIREBASE_ENABLED");
    return $value === false ? getenv("SPRING_PROFILES_ACTIVE") === "prod" : strtolower($value) === "true";
}

function firebaseAccountPath(): string
{
    $path = getenv("FIREBASE_SERVICE_ACCOUNT_PATH");
    if ($path !== false) return $path;
    return getenv("SPRING_PROFILES_ACTIVE") === "prod"
        ? "/run/secrets/firebase-service-account.json"
        : "../../secrets/firebase-service-account.json";
}

function deploymentKey(): array
{
    $path = getenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH") ?: "/etc/myscoutee/configuration/deployment-master-key";
    if (is_link($path) || !is_file($path)) {
        reject(503);
    }
    $raw = @file_get_contents($path, false, null, 0, 4097);
    if ($raw === false || strlen($raw) > 4096) {
        reject(503);
    }
    $text = trim($raw);
    $key = preg_match('/^[a-f0-9]{64}$/iD', $text) ? hex2bin($text) : base64_decode($text, true);
    if ($key === false && strlen($raw) === 32) {
        $key = $raw;
    }
    if ($key === false || strlen($key) !== 32) {
        reject(503);
    }
    return [$key, "sha256:" . hash("sha256", $key)];
}
function seal(string $purpose, string $value): array
{
    [$key, $id] = deploymentKey();
    $nonce = random_bytes(12);
    $data = openssl_encrypt(
        $value,
        "aes-256-gcm",
        $key,
        OPENSSL_RAW_DATA,
        $nonce,
        $tag,
        "myscoutee/deployment-configuration/v1/" . $purpose,
    );
    if ($data === false) {
        reject(503);
    }
    return [
        "algorithm" => "AES-256-GCM",
        "keyId" => $id,
        "nonce" => base64_encode($nonce),
        "ciphertext" => base64_encode($data . $tag),
    ];
}
function unseal(string $purpose, ?array $env): string
{
    [$key, $id] = deploymentKey();
    if (text($env, "algorithm") !== "AES-256-GCM" || text($env, "keyId") !== $id) {
        reject(503);
    }
    $nonce = base64_decode(text($env, "nonce"), true);
    $data = base64_decode(text($env, "ciphertext"), true);
    if (!$nonce || strlen($nonce) !== 12 || !$data || strlen($data) < 16) {
        reject(503);
    }
    $value = openssl_decrypt(
        substr($data, 0, -16),
        "aes-256-gcm",
        $key,
        OPENSSL_RAW_DATA,
        $nonce,
        substr($data, -16),
        "myscoutee/deployment-configuration/v1/" . $purpose,
    );
    if ($value === false) {
        reject(503);
    }
    return $value;
}
