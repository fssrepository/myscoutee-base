<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Response;

function advertiseMobile(Response $response, string $agent): void
{
    static $expires = 0,
        $published = [];
    if (
        !preg_match(
            '~(?:^| )MyScouteeMobile/(Android|iOS) MyScouteeBuild/(apk|play|huawei|ios)/([1-9][0-9]{0,9})$~D',
            $agent,
            $match,
        )
    ) {
        return;
    }
    [, $platform, $channel, $installed] = $match;
    if (($platform === "iOS") !== ($channel === "ios")) {
        return;
    }
    $now = hrtime(true);
    if ($now >= $expires) {
        $expires = $now + 5000000000;
        $published = [];
        $file = getenv("MOBILE_BUILD_FILE") ?: "/etc/myscoutee/update/mobile-builds.properties";
        if (is_readable($file)) {
            foreach (file($file, FILE_IGNORE_NEW_LINES) ?: [] as $line) {
                if (str_contains($line, "=")) {
                    [$key, $value] = explode("=", $line, 2);
                    $published[trim($key)] = trim($value);
                }
            }
        }
    }
    $value = $published[$channel] ?? getenv("MOBILE_" . strtoupper($channel) . "_BUILD");
    if (is_string($value) && ctype_digit($value) && (int) $value <= 2147483647 && (int) $value > (int) $installed) {
        $response->withHeader("X-MyScoutee-Mobile-Build", $channel . "/" . (int) $value);
    }
}
