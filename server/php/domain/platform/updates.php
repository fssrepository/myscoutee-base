<?php
declare(strict_types=1);
namespace MyScoutee;

use Workerman\Protocols\Http\Response;
use Workerman\Timer;
require_once __DIR__ . "/releases.php";
require_once __DIR__ . "/../notifications/releases.php";
function publishReleases(Server $server, array $databases, Releases $r, array $page): void
{
    foreach ($page["items"] as $item) {
        $tag = $item["updateManifest"]["releaseVersion"];
        if (version_compare($tag, $r->current, ">")) {
            foreach ($databases as $db) {
                notifyRelease($server, $db, $tag);
            }
        }
    }
}
function checkReleases(Server $server, array $databases): void
{
    $r = new Releases();
    $key = Releases::config(
        "RELEASE_PUBLIC_KEY_PATH",
        "/etc/" . $r->spec["package"] . "/update/release-public-key.pem",
    );
    if (is_file($key) && !is_link($key)) {
        publishReleases($server, $databases, $r, $r->catalog());
    }
}

function updateRecord(string $path, array $data, bool $replace = false): void
{
    $tmp = dirname($path) . "/." . bin2hex(random_bytes(16)) . ".tmp";
    $raw = json_encode($data, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
    $fp = fopen($tmp, "xb");
    if (!$fp) {
        reject(500);
    }
    try {
        if (!chmod($tmp, 0600) || fwrite($fp, $raw) !== strlen($raw) || !fsync($fp)) {
            reject(500);
        }
        if (!($replace ? rename($tmp, $path) : link($tmp, $path))) {
            reject(500);
        }
    } finally {
        fclose($fp);
        if (is_file($tmp)) {
            unlink($tmp);
        }
    }
}
function updateProgress(Releases $r, string $path, array &$row, string $phase, int $percent): void
{
    $row["phase"] = $phase;
    $row["percent"] = $percent;
    $row["updatedAt"] = now();
    $row["message"] = $r->spec["messages"][$phase];
    updateRecord($path . "/status.json", $row, true);
    $log = $path . "/events.ndjson";
    if (is_link($log)) {
        reject(500);
    }
    $fp = fopen($log, "ab");
    if (!$fp) {
        reject(500);
    }
    try {
        $raw = json_encode($row, JSON_THROW_ON_ERROR) . "\n";
        if (!chmod($log, 0600) || fwrite($fp, $raw) !== strlen($raw) || !fsync($fp)) {
            reject(500);
        }
    } finally {
        fclose($fp);
    }
}
function stageUpdate(Releases $r, array $row, array $m, ?string $prior): void
{
    $path = $r->root . "/staging/" . $row["jobId"];
    $partial = $path . "/.artifact.part";
    $sent = false;
    try {
        updateProgress($r, $path, $row, "DOWNLOADING", 10);
        $fp = fopen($partial, "xb");
        if (!$fp) {
            reject(500);
        }
        try {
            $hash = hash_init("sha256");
            $size = $m["artifactSizeBytes"];
            $received = $r->load($m["artifactUrl"], $size, function (string $chunk, int $written) use (
                $fp,
                $hash,
                $size,
                $path,
                $r,
                &$row,
            ) {
                if (fwrite($fp, $chunk) !== strlen($chunk)) {
                    reject(500);
                }
                hash_update($hash, $chunk);
                $pc = 10 + intdiv($written * 50, $size);
                if ($pc >= $row["percent"] + 5) {
                    updateProgress($r, $path, $row, "DOWNLOADING", $pc);
                }
            });
            if ($received !== $size || "sha256:" . hash_final($hash) !== $m["artifactSha256"] || !fsync($fp)) {
                return;
            }
        } finally {
            fclose($fp);
        }
        if (!rename($partial, $path . "/myscoutee.deb")) {
            return;
        }
        updateProgress($r, $path, $row, "STAGING", 65);
        updateRecord($r->root . "/requests/" . $row["jobId"] . ".json", [
            "schema_version" => 1,
            "job_id" => $row["jobId"],
            "requested_at" => $row["requestedAt"],
            "requested_by" => $row["requestedBy"],
            "manifest_hash" => $row["manifestHash"],
            "release_version" => $m["releaseVersion"],
            "channel" => $m["channel"],
            "artifact_name" => "myscoutee.deb",
            "artifact_size_bytes" => $size,
            "artifact_sha256" => $m["artifactSha256"],
            "package_signing_key_id" => $m["packageSigningKeyId"],
            "package_signature" => $m["packageSignature"],
            "rollback_job_id" => $prior,
        ]);
        $sent = true;
        updateProgress($r, $path, $row, "AWAITING_HOST", 70);
    } finally {
        if (!$sent) {
            if (is_file($partial)) {
                unlink($partial);
            }
            updateProgress($r, $path, $row, "FAILED", 100);
        }
    }
}

function approveUpdate(Releases $r, string $actor, string $announcement, ?string $prior): Response
{
    if ($actor === "" || strpbrk($actor, "\r\n") !== false || mb_strlen($actor) > 160) {
        reject(400);
    }
    if ($prior !== null) {
        if (!preg_match(Releases::JOB, $prior)) {
            reject(400);
        }
        $point = $r->directory($r->root) ? $r->recovery() : null;
        if (!$point || $point["jobId"] !== $prior) {
            reject(409);
        }
        $item = $r->catalog($point["targetVersion"]);
        if ($item["updateManifest"]["artifactSha256"] !== $point["artifactSha256"]) {
            reject(409);
        }
    } else {
        if (!preg_match('/^ann_[a-f0-9]{32}$/D', $announcement)) {
            reject(400);
        }
        $item = $r->catalog()["items"][0] ?? null;
        if (!$item || $item["announcementId"] !== $announcement) {
            reject(409);
        }
    }
    $m = $item["updateManifest"];
    if (
        !preg_match(Releases::VERSION, $r->current) ||
        (!$prior &&
            (version_compare($r->current, $m["minimumCompatibleVersion"], "<") ||
                version_compare($r->current, $m["maximumCompatibleVersion"], ">") ||
                version_compare($m["releaseVersion"], $r->current, "<=")))
    ) {
        reject(409);
    }
    foreach (["", "/staging", "/jobs", "/requests"] as $name) {
        $dir = $r->root . $name;
        if (!$r->directory($dir) && !@mkdir($dir, 0700, true) && !$r->directory($dir)) {
            reject(500);
        }
    }
    $stage = $r->root . "/staging";
    $lock = fopen($stage, "r");
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) {
        reject(409);
    }
    try {
        if (glob($r->root . "/requests/upd_*.json")) {
            reject(409);
        }
        foreach ($r->jobs("jobs") as $id) {
            $job = $r->status("jobs", $id);
            if ($job && !in_array($job["phase"], $r->spec["terminal"], true)) {
                reject(409);
            }
        }
        $reserve = filter_var(Releases::config("STAGING_SAFETY_RESERVE_BYTES", "536870912"), FILTER_VALIDATE_INT);
        if ($reserve === false || $reserve < 0 || disk_free_space($stage) < $reserve + $m["artifactSizeBytes"]) {
            reject(507);
        }
        $id = "upd_" . bin2hex(random_bytes(16));
        $path = $stage . "/" . $id;
        if (!mkdir($path, 0700)) {
            reject(500);
        }
        $row = [
            "schemaVersion" => 1,
            "jobId" => $id,
            "requestedAt" => now(),
            "requestedBy" => $actor,
            "currentVersion" => $r->current,
            "targetVersion" => $m["releaseVersion"],
            "manifestHash" => $item["updateManifestHash"],
            "channel" => $m["channel"],
            "artifactSha256" => $m["artifactSha256"],
            "backupPath" => null,
            "monitorToken" => null,
        ];
        updateProgress($r, $path, $row, "CHECKING", 5);
        $initial = $row;
        if (Releases::flag("MONITOR_ENABLED")) {
            $token = bin2hex(random_bytes(32));
            updateRecord($path . "/monitor.json", [
                "jobId" => $id,
                "tokenSha256" => hash("sha256", $token),
                "expiresAt" => time() + 3600,
            ]);
            $initial["monitorToken"] = $token;
        }
        // Pass the locked directory to the downloader. Never block a WebSocket worker on a large package.
        $process = proc_open(
            [PHP_BINARY, __DIR__ . "/stage.php"],
            [0 => ["pipe", "r"], 1 => ["file", "/dev/null", "w"], 2 => STDERR, 3 => $lock],
            $pipes,
        );
        if (!$process) {
            reject(500);
        }
        $command = json_encode([$row, $m, $prior], JSON_THROW_ON_ERROR);
        $written = fwrite($pipes[0], $command);
        fclose($pipes[0]);
        $timer = Timer::add(0.5, function () use ($process, &$timer) {
            if (!proc_get_status($process)["running"]) {
                Timer::del($timer);
                proc_close($process);
            }
        });
        if ($written !== strlen($command)) {
            reject(500);
        }
        return json($initial, 202);
    } finally {
        fclose($lock);
    }
}

function updates(Server $app): void
{
    $r = new Releases();
    $base = "/operator/updates";
    $handler = function (Context $ctx, ?string $id = null) use ($r, $base): array|Response {
        $user = identify($ctx);
        if (!$user["operator"]) {
            reject(403);
        }
        $path = $ctx->request->path();
        if ($ctx->request->method() === "POST") {
            $data = $id === null ? $ctx->body() : [];
            if ($ctx->demo || !Releases::flag("ENABLED")) {
                reject(409);
            }
            return approveUpdate($r, $user["userId"], text($data, "announcementId"), $id);
        }
        if (str_starts_with($path, $base . "/releases")) {
            $page = $r->catalog($id);
            if (!$id) {
                publishReleases($ctx->server, [$ctx->db], $r, $page);
            }
            return $page;
        }
        if ($id === null) {
            return $r->overview($ctx->demo);
        }
        if ($ctx->demo) {
            reject(409);
        }
        return $r->job($id, str_ends_with($path, "/events"), $ctx->query);
    };
    foreach (["", "/jobs/{id}", "/jobs/{id}/events", "/releases", "/releases/{version}"] as $path) {
        $app->route("GET", $base . $path, $handler);
    }
    $app->route("POST", $base, $handler);
    $app->route("POST", $base . "/jobs/{id}/rollback", $handler);
}
