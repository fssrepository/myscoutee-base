<?php
declare(strict_types=1);
namespace MyScoutee;
use GuzzleHttp\Client as ReleaseClient;
use GuzzleHttp\Psr7\Uri;
use GuzzleHttp\Psr7\UriResolver;

final class Releases
{
    const JOB = '/^upd_[0-9a-f]{32}$/D';
    const VERSION = '/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}(-qa\.[1-9]\d*)?$/D';
    const HASH = '/^sha256:[a-f0-9]{64}$/D';
    public readonly array $spec;
    public readonly string $root;
    public readonly string $current;
    private readonly string $api;
    private readonly string $downloads;
    private readonly string $repo;
    public static function config(string $name, string $fallback = ""): string
    {
        $v = getenv("OPERATOR_UPDATE_" . $name);
        return $v === false ? $fallback : $v;
    }
    public static function flag(string $name): bool
    {
        return strtolower(self::config($name)) === "true";
    }
    public function __construct()
    {
        $this->spec = json_decode(
            file_get_contents(dirname(__DIR__, 3) . "/resources/platform/update.json"),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
        $this->root = self::config("STATE_DIR", "/var/lib/" . $this->spec["package"] . "/update");
        $this->current = getenv("MYSCOUTEE_VERSION") ?: "1.6.0";
        $this->api = rtrim(self::config("RELEASE_API_ORIGIN", "https://api.github.com"), "/");
        $this->downloads = rtrim(self::config("RELEASE_DOWNLOAD_ORIGIN", "https://github.com"), "/");
        $this->repo = self::config("GITHUB_REPOSITORY", "fssrepository/" . $this->spec["package"]);
    }
    public function directory(string $path): bool
    {
        if (!str_starts_with($path, "/") || is_link($path)) {
            reject(500);
        }
        if (!file_exists($path)) {
            return false;
        }
        if (!is_dir($path)) {
            reject(500);
        }
        return true;
    }
    private function read(string $path, int $limit = 65536): ?string
    {
        if (!$this->directory(dirname($path)) || is_link($path) || !is_file($path)) {
            return null;
        }
        $data = file_get_contents($path, false, null, 0, $limit + 1);
        if ($data === false || strlen($data) > $limit) {
            reject(500);
        }
        return $data;
    }
    private function decode(string $data, string $id): array
    {
        $v = json_decode($data, true);
        if (
            ($v["schemaVersion"] ?? null) !== 1 ||
            ($v["jobId"] ?? null) !== $id ||
            empty($v["phase"]) ||
            !is_int($v["percent"] ?? null) ||
            $v["percent"] < 0 ||
            $v["percent"] > 100
        ) {
            reject(500);
        }
        return array_replace(
            array_fill_keys($this->spec["statusFields"], null),
            array_intersect_key($v, array_flip($this->spec["statusFields"])),
        );
    }
    public function status(string $area, string $id): ?array
    {
        if (!$this->directory($this->root . "/" . $area)) {
            return null;
        }
        $raw = $this->read($this->root . "/" . $area . "/" . $id . "/status.json");
        return $raw === null ? null : $this->decode($raw, $id);
    }
    public function recovery(): ?array
    {
        $v = json_decode($this->read($this->root . "/runtime/recovery.json", 4096) ?? "{}", true);
        if (
            text($v, "fromVersion") !== $this->current ||
            !preg_match(self::JOB, text($v, "jobId")) ||
            !preg_match(self::HASH, text($v, "artifactSha256")) ||
            !preg_match(self::VERSION, text($v, "targetVersion"))
        ) {
            return null;
        }
        return strings($v, "jobId targetVersion fromVersion artifactSha256");
    }
    public function jobs(string $area): \Generator
    {
        $dir = $this->root . "/" . $area;
        if (!$this->directory($dir)) {
            return;
        }
        foreach (new \FilesystemIterator($dir) as $entry) {
            if ($entry->isDir() && !$entry->isLink() && preg_match(self::JOB, $entry->getFilename())) {
                yield $entry->getFilename();
            }
        }
    }
    public function overview(bool $demo): array
    {
        clearstatcache();
        $result = [
            "enabled" => !$demo && self::flag("ENABLED"),
            "currentVersion" => $this->current,
            "latestJob" => null,
            "rollback" => null,
        ];
        if ($demo || !$this->directory($this->root)) {
            return $result;
        }
        $rows = [];
        foreach (["staging", "jobs"] as $area) {
            foreach ($this->jobs($area) as $id) {
                try {
                    $row = $this->status($area, $id);
                    if (!$row || !$row["updatedAt"] || !$row["requestedAt"]) {
                        continue;
                    }
                    $rows[$id] = [
                        new \DateTimeImmutable($row["updatedAt"]),
                        new \DateTimeImmutable($row["requestedAt"]),
                        $area === "jobs",
                        $id,
                        $row,
                    ];
                } catch (\Exception) {
                }
            }
        }
        if ($rows) {
            $result["latestJob"] = max($rows)[4];
        }
        $result["rollback"] = $this->recovery();
        return $result;
    }
    public function job(string $id, bool $events, array $query): array
    {
        clearstatcache();
        $after = filter_var($query["after"] ?? 0, FILTER_VALIDATE_INT);
        $limit = filter_var($query["limit"] ?? 50, FILTER_VALIDATE_INT);
        if (!preg_match(self::JOB, $id) || $after === false || $after < 0 || $limit < 1 || $limit > 100) {
            reject(400);
        }
        if (!$this->directory($this->root)) {
            reject(404);
        }
        $row = $this->status("jobs", $id);
        if (!$row) {
            $row = $this->status("staging", $id);
            $dir = $this->root . "/requests/rejected";
            if ($this->directory(dirname($dir)) && $this->directory($dir) && glob($dir . "/*-" . $id . ".json")) {
                $row = array_replace($row ?? [], [
                    "schemaVersion" => 1,
                    "jobId" => $id,
                    "phase" => "REJECTED",
                    "percent" => 100,
                    "updatedAt" => now(),
                    "message" => $this->spec["messages"]["REJECTED"],
                    "monitorToken" => null,
                    "backupPath" => null,
                ]);
            }
        }
        if (!$row) {
            reject(404);
        }
        if (!$events) {
            return $row;
        }
        $count = 0;
        $items = [];
        $last = null;
        $add = function ($status) use (&$count, &$items, &$last, $after, $limit) {
            $last = $status;
            if (++$count > $after && count($items) < $limit) {
                $items[] = ["sequence" => $count, "status" => $status];
            }
        };
        foreach (["staging", "jobs"] as $area) {
            if (!$this->directory($this->root . "/" . $area)) {
                continue;
            }
            $content = $this->read($this->root . "/" . $area . "/" . $id . "/events.ndjson", 16 << 20);
            if (!$content) {
                continue;
            }
            foreach (explode("\n", rtrim($content), 10001) as $n => $line) {
                if ($n >= 10000) {
                    reject(500);
                }
                if (trim($line) !== "") {
                    try {
                        $add($this->decode($line, $id));
                    } catch (Rejected) {
                        break;
                    }
                }
            }
        }
        foreach (["phase", "percent", "updatedAt"] as $key) {
            if (($last[$key] ?? null) !== $row[$key]) {
                $add($row);
                break;
            }
        }
        return [
            "items" => $items,
            "nextAfter" => min($count, $after + count($items)),
            "terminal" => in_array($row["phase"], $this->spec["terminal"], true),
        ];
    }
    private static function canonical(string $prefix, array $m, array $fields): string
    {
        $payload = $prefix . "\n";
        foreach ($fields as $key) {
            $v = $m[$key] ?? "";
            if (is_bool($v)) {
                $v = $v ? "true" : "false";
            }
            if (!(is_string($v) || is_int($v)) || strpbrk((string) $v, "\r\n") !== false) {
                reject(502);
            }
            $payload .= $v . "\n";
        }
        return $payload;
    }
    private static function bytes(string $s): string
    {
        $b = base64_decode($s, true);
        if (!$b || base64_encode($b) !== $s) {
            reject(502);
        }
        return $b;
    }
    private function verify(array $signed): array
    {
        if (count($signed) !== 3 || ($signed["schemaVersion"] ?? null) !== 1) {
            reject(502);
        }
        $der = $this->read(
            self::config(
                "RELEASE_PUBLIC_KEY_PATH",
                "/etc/" . $this->spec["package"] . "/update/release-public-key.pem",
            ),
            4096,
        );
        if (!$der) {
            reject(428);
        }
        if (
            preg_match(
                '~^-----BEGIN PUBLIC KEY-----\s+([a-zA-Z0-9+/\s=]+)-----END PUBLIC KEY-----$~D',
                trim($der),
                $matches,
            )
        ) {
            $der = self::bytes(preg_replace("/\s+/", "", $matches[1]));
        }
        if (strlen($der) !== 44 || !str_starts_with($der, hex2bin("302a300506032b6570032100"))) {
            reject(502);
        }
        $key = substr($der, 12);
        $raw = self::bytes($signed["manifestBase64"]);
        if (
            !sodium_crypto_sign_verify_detached(
                self::bytes($signed["signature"]),
                "myscoutee-update-catalog-v1\n" . $raw,
                $key,
            )
        ) {
            reject(502);
        }
        $m = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        if (
            $m["manifest_version"] !== "1" ||
            $m["status"] !== "AVAILABLE" ||
            $m["backup_required"] !== false ||
            $m["package_signing_key_id"] !== "pkey_" . substr(hash("sha256", $der), 0, 32) ||
            !is_int($m["artifact_size_bytes"]) ||
            $m["artifact_size_bytes"] < 1 ||
            $m["artifact_size_bytes"] > (int) self::config("MAX_ARTIFACT_BYTES", "4294967296") ||
            !is_int($m["expected_downtime_seconds"]) ||
            $m["expected_downtime_seconds"] < 0 ||
            !preg_match('/^[a-z][a-z0-9._-]{0,31}$/D', $m["channel"]) ||
            !preg_match(self::HASH, $m["artifact_sha256"]) ||
            !preg_match(self::VERSION, $m["minimum_compatible_version"]) ||
            !preg_match(self::VERSION, $m["maximum_compatible_version"]) ||
            version_compare($m["minimum_compatible_version"], $m["maximum_compatible_version"], ">") ||
            !str_ends_with($m["published_at"], "Z") ||
            !strtotime($m["published_at"]) ||
            !sodium_crypto_sign_verify_detached(
                self::bytes($m["package_signature"]),
                self::canonical("myscoutee-release-package-v1", $m, $this->spec["packageFields"]),
                $key,
            )
        ) {
            reject(502);
        }
        $hash = hash(
            "sha256",
            self::canonical("myscoutee-registry-update-manifest-v1", $m, $this->spec["manifestFields"]),
        );
        $view = [
            "packageSigningKeyConfigured" => true,
            "packageSigningKeyMatches" => true,
            "packageSignatureVerified" => true,
        ];
        foreach ($this->spec["manifestFields"] as $k) {
            $view[lcfirst(str_replace(" ", "", ucwords(str_replace("_", " ", $k))))] = $m[$k] ?? "";
        }
        return [
            "sequence" => 1,
            "announcementId" => "ann_" . substr($hash, 0, 32),
            "kind" => "UPDATE",
            "severity" => "NOTICE",
            "publishedAt" => $m["published_at"],
            "expiresAt" => null,
            "titleKey" => null,
            "bodyKey" => null,
            "localizations" => [],
            "links" => [],
            "announcementHash" => "sha256:" . $hash,
            "updateManifestHash" => "sha256:" . $hash,
            "updateManifest" => $view,
        ];
    }
    public function load(string $url, int $limit, ?callable $write = null): array|int
    {
        foreach ([$this->api, $this->downloads] as $base) {
            if (!preg_match('~^https://[a-zA-Z0-9.-]+(:[1-9]\d*)?$~D', $base)) {
                reject(502);
            }
        }
        $allowed = [$this->downloads];
        if (!$write) {
            $allowed[] = $this->api;
        }
        if ($this->downloads === "https://github.com") {
            array_push(
                $allowed,
                "https://release-assets.githubusercontent.com",
                "https://objects.githubusercontent.com",
            );
        }
        $client = new ReleaseClient([
            "allow_redirects" => false,
            "proxy" => "",
            "timeout" => $write ? 1800 : 30,
            "connect_timeout" => 10,
            "stream" => true,
            "verify" => self::config("TLS_CA_CERTIFICATE") ?: true,
            "headers" => ["Accept" => "application/octet-stream, application/vnd.github+json"],
        ]);
        $uri = new Uri($url);
        for ($i = 0; $i <= 5; $i++) {
            if (
                $uri->getFragment() ||
                $uri->getUserInfo() ||
                !in_array($uri->getScheme() . "://" . $uri->getAuthority(), $allowed, true)
            ) {
                reject(502);
            }
            $res = $client->request("GET", $uri);
            if (in_array($res->getStatusCode(), [301, 302, 303, 307, 308], true)) {
                $uri = UriResolver::resolve($uri, new Uri($res->getHeaderLine("Location")));
                continue;
            }
            if ($res->getStatusCode() !== 200) {
                reject(502);
            }
            $body = $res->getBody();
            $data = "";
            $size = 0;
            while (!$body->eof()) {
                $chunk = $body->read(65536);
                $size += strlen($chunk);
                if ($size > $limit) {
                    reject(502);
                }
                if ($write) {
                    $write($chunk, $size);
                } else {
                    $data .= $chunk;
                }
            }
            return $write ? $size : json_decode($data, true, flags: JSON_THROW_ON_ERROR);
        }
        reject(502);
    }
    private function matches(string $name, string $v): bool
    {
        return (bool) preg_match(
            "~^" . preg_quote($this->spec["package"] . "_" . $v . "-php_", "~") . '[a-z0-9][a-z0-9-]{0,31}\.deb$~D',
            $name,
        );
    }
    public function catalog(?string $exact = null): array
    {
        if ($exact !== null && !preg_match(self::VERSION, $exact)) {
            reject(400);
        }
        if (!preg_match('~^[\w.-]+/[\w.-]+$~D', $this->repo)) {
            reject(503);
        }
        try {
            $rows = $this->load($this->api . "/repos/" . $this->repo . "/releases?per_page=100", 2 << 20);
            if (!array_is_list($rows)) {
                reject(502);
            }
            $best = null;
            $tag = null;
            foreach ($rows as $row) {
                $v = preg_replace("/^v/", "", $row["tag_name"]);
                if (
                    $row["draft"] ||
                    ($row["prerelease"] && !self::flag("INCLUDE_PRERELEASES")) ||
                    ($exact !== null && $exact !== $v)
                ) {
                    continue;
                }
                if (!array_any($row["assets"], fn($a) => $this->matches($a["name"], $v))) {
                    continue;
                }
                if (!preg_match(self::VERSION, $v)) {
                    reject(502);
                }
                if (!$best || version_compare($tag, $v, "<")) {
                    $best = $row;
                    $tag = $v;
                }
            }
            if (!$best && $exact !== null) {
                reject(409);
            }
            if (!$best) {
                return ["checkedAt" => now(), "items" => []];
            }
            $prefix = $this->downloads . "/" . $this->repo . "/releases/download/" . $best["tag_name"] . "/";
            $file = "myscoutee-update-php.json";
            $assets = array_values(array_filter($best["assets"], fn($a) => $a["name"] === $file));
            if (!$assets) {
                reject(412);
            }
            if (count($assets) !== 1 || $assets[0]["browser_download_url"] !== $prefix . $file) {
                reject(502);
            }
            $item = $this->verify($this->load($prefix . $file, 256 << 10));
            $m = $item["updateManifest"];
            if (
                $m["releaseVersion"] !== $tag ||
                !array_any(
                    $best["assets"],
                    fn($a) => $a["browser_download_url"] === $m["artifactUrl"] &&
                        $m["artifactUrl"] === $prefix . $a["name"] &&
                        $a["size"] === $m["artifactSizeBytes"] &&
                        $this->matches($a["name"], $tag),
                )
            ) {
                reject(502);
            }
            return $exact !== null ? $item : ["checkedAt" => now(), "items" => [$item]];
        } catch (Rejected $e) {
            throw $e;
        } catch (\Throwable) {
            reject(502);
        }
    }
}
