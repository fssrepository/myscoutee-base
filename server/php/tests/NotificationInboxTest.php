<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatRooms.php";

$db = snapshotContext([])->db;
$preferences = function (string $body, string $owner = "owner") use ($db) {
    $path = "/notifications/preferences";
    $ctx = snapshotContext(["userId" => $owner], $path . "?userId=other", null, $db, "PUT", $body);
    inbox($ctx->server);
    return readRoom($ctx, $path, "PUT");
};
foreach (['{', '{}', '{"muted":true} {}', '{"muted":"false"}', '{"muted":1}', '{"muted":null}'] as $body) {
    expectRoomStatus(400, fn() => $preferences($body));
}
expectRoomStatus(401, fn() => $preferences('{"muted":true}', ' '));
foreach ([true, false] as $muted) {
    if ($preferences(json_encode(["muted" => $muted, "userId" => "other"])) !== ["muted" => $muted] ||
        end($db->users->writes) !== [["userId" => "owner"], ['$set' => ["notificationPreferences.muted" => $muted]], []]) {
        throw new \RuntimeException("Wrong notification preference or owner");
    }
}
$db->users->failWrite = 3;
expectRoomStatus(503, fn() => $preferences('{"muted":true}'));
echo "PASS preferences require an authenticated owner and a boolean\n";
