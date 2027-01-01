<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatRooms.php";

$user = ["userId" => "viewer"];
$ctx = snapshotContext($user);
$call = new ChatCall($ctx, $user, "room");
$rows = $ctx->db->chats;
$session = (new \ReflectionProperty($call, "session"))->getValue($call);
$frame = ["kind" => "roster", "participants" => ["viewer"]];
if ($call->frame(["except" => $session]) !== null || $call->frame(["targets" => ["other" => true]]) !== null || $rows->queries) {
    throw new \RuntimeException("Excluded session attempted a room lookup");
}
$packet = ["chatId" => "room", "frame" => $frame, "targets" => [$session => true]];
$rows->rows = [["id" => "room", "ownerUserId" => "viewer"]];
if ($call->frame($packet) !== $frame + ["selfSessionId" => $session]
    || $call->frame(["frame" => ["kind" => "signal"]]) !== ["kind" => "signal"]) {
    throw new \RuntimeException("Call frame addressed to the wrong session");
}
$rows->rows = [];
expectRoomStatus(404, fn() => $call->frame($packet));
$rows->failed = true;
try {
    $call->frame($packet);
    throw new \RuntimeException("Delivered a frame during a lookup failure");
} catch (\MongoDB\Driver\Exception\RuntimeException) {}
echo "PASS call recipient and current room access\n";
