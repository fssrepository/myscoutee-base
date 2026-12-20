<?php
declare(strict_types=1);
namespace MyScoutee;
final class Callback
{
    private static function external(string $ip): bool
    {
        if (!filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_GLOBAL_RANGE)) {
            return false;
        }
        if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
            return ip2long($ip) < ip2long("224.0.0.0") &&
                !preg_match("/^(192\.0\.|192\.88\.99\.|198\.(18|19)\.|198\.51\.100\.|203\.0\.113\.)/", $ip);
        }
        [$x, $y] = array_values(unpack("n2", inet_pton($ip)));
        return $x >= 0x2000 &&
            $x < 0x4000 &&
            $x !== 0x2002 &&
            !($x === 0x2001 && ($y < 0x200 || $y === 0xdb8)) &&
            !($x === 0x3fff && $y < 0x1000);
    }
    public static function address(string $url): string
    {
        $u = parse_url($url);
        $host = trim($u["host"] ?? "", "[]");
        if (
            strlen($url) > 2048 ||
            str_contains($url, "\\") ||
            preg_match('/[\s#\x00-\x1f]/', $url) ||
            ($u["scheme"] ?? "") !== "https" ||
            isset($u["user"]) ||
            ($u["port"] ?? 443) !== 443 ||
            !preg_match('/^[a-zA-Z0-9.:-]+$/D', $host)
        ) {
            return "";
        }
        if (preg_match('/^[0-9.]+$/D', $host) || str_contains($host, ":")) {
            return self::external($host) ? $host : "";
        }
        return $host;
    }
    public static function key(string $value): string
    {
        if (strlen($value) > 96 || !preg_match('~^whsec_[a-zA-Z0-9+/]+={0,2}$~D', $value)) {
            throw new \InvalidArgumentException();
        }
        $key = base64_decode(substr($value, 6), true);
        if ($key === false || strlen($key) < 24 || strlen($key) > 64) {
            throw new \InvalidArgumentException();
        }
        return $key;
    }
    public static function send(string $url, string $sub, string $id, array $keys, string $body): array
    {
        $host = self::address($url);
        if (!$host || strlen($body) > 262144) {
            throw new \InvalidArgumentException();
        }
        $literal = filter_var($host, FILTER_VALIDATE_IP);
        $ips = $literal ? [$host] : gethostbynamel($host);
        if (!$ips) {
            throw new \RuntimeException();
        }
        foreach ($ips as $ip) {
            if (!self::external($ip)) {
                throw new \InvalidArgumentException();
            }
        }
        $ts = (string) time();
        $signature = implode(
            " ",
            array_map(
                fn($k) => "v1," .
                    base64_encode(hash_hmac("sha256", $id . "." . $ts . "." . $body, self::key($k), true)),
                $keys,
            ),
        );
        $headers = [
            "webhook-id: $id",
            "webhook-timestamp: $ts",
            "webhook-signature: $signature",
            "X-MCP-Subscription-Id: $sub",
            "Accept: application/json",
            "Content-Type: application/json",
        ];
        $r = curl_init($url);
        $response = "";
        curl_setopt_array($r, [
            CURLOPT_PROXY => "",
            CURLOPT_PROTOCOLS => CURLPROTO_HTTPS,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $body,
            CURLOPT_TIMEOUT => 5,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RESOLVE => $literal ? [] : [$host . ":443:" . $ips[0]],
            CURLOPT_WRITEFUNCTION => function ($r, $chunk) use (&$response) {
                if (strlen($response) + strlen($chunk) > 65536) {
                    return 0;
                }
                $response .= $chunk;
                return strlen($chunk);
            },
        ]);
        if (curl_exec($r) === false) {
            throw new \RuntimeException();
        }
        return [curl_getinfo($r, CURLINFO_RESPONSE_CODE), $response];
    }
}
