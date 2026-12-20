<?php
declare(strict_types=1);
namespace MyScoutee;

function downloadImage(string $url): ?array
{
    for ($hop = 0; $hop < 4; $hop++) {
        $parts = parse_url($url);
        if (
            !$parts ||
            !in_array($parts["scheme"] ?? "", ["http", "https"], true) ||
            isset($parts["user"]) ||
            empty($parts["host"]) ||
            str_contains($url, "\\")
        ) {
            return null;
        }
        $host = $parts["host"];
        if (!preg_match('/^[a-zA-Z0-9.-]+$/D', $host)) {
            return null;
        }
        $port = $parts["port"] ?? ($parts["scheme"] === "https" ? 443 : 80);
        $ips = gethostbynamel($host);
        if (!$ips) {
            return null;
        }
        foreach ($ips as $ip) {
            if (
                !filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_GLOBAL_RANGE) ||
                ip2long($ip) >= ip2long("224.0.0.0")
            ) {
                return null;
            }
        }
        $request = curl_init($url);
        $data = "";
        curl_setopt_array($request, [
            CURLOPT_PROXY => "",
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_TIMEOUT => 8,
            CURLOPT_RESOLVE => [$host . ":" . $port . ":" . $ips[0]],
            CURLOPT_HTTPHEADER => ["Accept: image/jpeg,image/png,image/webp,image/gif"],
            CURLOPT_WRITEFUNCTION => function ($handle, $chunk) use (&$data) {
                if (strlen($data) + strlen($chunk) > MAX_FILE_BYTES) {
                    return 0;
                }
                $data .= $chunk;
                return strlen($chunk);
            },
        ]);
        if (!curl_exec($request)) {
            return null;
        }
        $info = curl_getinfo($request);
        if ($info["http_code"] >= 300 && $info["http_code"] < 400 && !empty($info["redirect_url"])) {
            $url = $info["redirect_url"];
            continue;
        }
        $mime = strtolower(explode(";", $info["content_type"] ?? "")[0]);
        if ($info["http_code"] !== 200 || !in_array($mime, ACCEPTED_MEDIA["images"], true) || $data === "") {
            return null;
        }
        return [$data, $mime];
    }
    return null;
}
function convertImages(string $data, string $mime): array
{
    $source = tmpfile();
    if (!$source) {
        reject(503);
    }
    try {
        if (fwrite($source, $data) !== strlen($data)) {
            reject(503);
        }
        $path = stream_get_meta_data($source)["uri"];
        $images = [];
        foreach (["small" => [128, 76], "medium" => [640, 82], "large" => [1280, 86]] as $kind => [$size, $quality]) {
            $command = [
                "timeout",
                "12",
                "convert",
                explode("/", $mime)[1] . ":" . $path . "[0]",
                "-auto-orient",
                "-strip",
                "-resize",
                $size . "x" . $size . ">",
                "-quality",
                (string) $quality,
                "webp:-",
            ];
            $process = proc_open(
                $command,
                [0 => ["file", "/dev/null", "r"], 1 => ["pipe", "w"], 2 => ["file", "/dev/null", "w"]],
                $pipes,
            );
            if (!$process) {
                reject(503);
            }
            $content = stream_get_contents($pipes[1]);
            fclose($pipes[1]);
            if (proc_close($process) !== 0 || !$content) {
                reject(503);
            }
            $images[$kind] = $content;
        }
        return $images;
    } finally {
        fclose($source);
    }
}
