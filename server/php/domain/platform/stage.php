<?php
declare(strict_types=1);
namespace MyScoutee;
umask(0077);
require dirname(__DIR__, 3) . "/vendor/autoload.php";
require dirname(__DIR__, 2) . "/common/bootstrap.php";
require __DIR__ . "/../accounts/session.php";
require __DIR__ . "/updates.php";
$lock = fopen("php://fd/3", "r");
if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) {
    exit(1);
}
[$job, $manifest, $previous] = json_decode(stream_get_contents(STDIN, 65536), true, flags: JSON_THROW_ON_ERROR);
try {
    stageUpdate(new Releases(), $job, $manifest, $previous);
} catch (\Throwable $error) {
    error_log("Update staging failed: " . get_class($error));
    exit(1);
}
