<?php
declare(strict_types=1);
namespace MyScoutee;

use Workerman\Connection\TcpConnection;
use Workerman\Events\Select;
use Workerman\Protocols\Http\Request;
use Workerman\Timer;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatPresence.php";
require __DIR__ . "/support/ChatRooms.php";

final class SocketConnection extends TcpConnection
{
    public array $sent = [];
    public bool $closed = false;
    public function __construct()
    {
        static $nextId = 0;
        $this->id = ++$nextId;
        $this->context = new \stdClass();
    }
    public function __destruct() {}
    public function destroy(): void { $this->close(); }
    public function getRemoteIp(): string { return "127.0.0.1"; }
    public function send(mixed $sendBuffer, bool $raw = false): ?bool
    {
        $this->sent[] = $raw ? $sendBuffer : json_decode($sendBuffer, true, flags: JSON_THROW_ON_ERROR);
        return true;
    }
    public function close(mixed $data = null, bool $raw = false): void
    {
        $this->closed = true;
        ($this->onClose)($this);
    }
}

$timers = new Select();
Timer::init($timers);
$app = new Server();
$db = $app->real = $app->demo = new class extends \MongoDB\Database {
    public SnapshotRows $chats, $chatMessages, $users, $accessPolicyDefinitions, $i18n_messages, $i18n_bundles;
    public function __construct()
    {
        foreach (["chats", "chatMessages", "users", "accessPolicyDefinitions", "i18n_messages", "i18n_bundles"] as $name) $this->$name = new SnapshotRows();
    }
};
$db->chats->rows = [["id" => "room", "ownerUserId" => "viewer"]];
$db->users->rows = [["userId" => "viewer"]];
$db->i18n_messages->rows = [
    ["key" => "chat.send.failed", "value" => "failed"], ["key" => "chat.call.error.signaling", "value" => "call failed"],
];
$db->accessPolicyDefinitions->rows = [["permission" => "chat.message.edit", "resourceType" => "chat", "grants" => []]];
$db->chatMessages->rows = [["id" => "m", "text" => "hello", "chatId" => "room", "senderAvatar" => ["id" => "viewer"], "clientId" => "stored"]];
$redis = $app->redis = new class extends \Redis {
    use ChatPresence { zRem as removeSocket; }
    public bool $failLeave = false;
    public array $batch = [];
    public function zRem(mixed $key, mixed $member, mixed ...$other_members): int
    {
        if ($this->failLeave) throw new \RedisException("offline");
        return $this->removeSocket($key, $member, ...$other_members);
    }
    public function watch(string|array $key, string ...$other_keys): bool
    {
        throw new \RedisException("disconnected");
    }
    public function xRevRange(string $key, string $end, string $start, int $count = -1): array
    {
        return $key === STREAM ? ["1-0" => []] : [];
    }
    public function xRead(array $streams, int $count = -1, int $block = -1): array
    {
        return $this->batch;
    }
};
socket($app);
$handler = (new \ReflectionProperty(Server::class, "routes"))->getValue($app)["GET /activities/chats/ws"];
$rooms = (new \ReflectionFunction($handler))->getClosureThis();
$poll = (new \ReflectionMethod($rooms, "poll"))->getClosure($rooms);
$open = function ($query, $headers = "Upgrade: websocket\r\n", $connectionHeader = "Upgrade") use ($app, $handler) {
    $request = new Request("GET /activities/chats/ws?$query HTTP/1.1\r\nHost: local\r\nConnection: $connectionHeader\r\n$headers"
        . "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
    $connection = new SocketConnection();
    $ctx = new Context($app, $request, $connection);
    $ctx->delegated = ["userId" => "viewer"];
    $handler($ctx);
    return $connection;
};
expectRoomStatus(403, fn() => $open("chatId=room", "Origin: https://other.invalid\r\n"));
expectRoomStatus(426, fn() => $open("chatId=room", ""));
expectRoomStatus(426, fn() => $open("chatId=room", "Upgrade: websocket\r\n", "keep-alive"));
$db->chats->rows = [];
expectRoomStatus(404, fn() => $open("chatId=absent", ""));
$db->chats->rows = [["id" => "room", "ownerUserId" => "viewer"]];
foreach (["", "chatId=%20&chatId=other", "chatId=%zz", "chatId=room&bad=%", "chatId=x;y"] as $query) {
    expectRoomStatus(400, fn() => $open($query));
}
$ws = $open("chatId=%20room%20");
if (!str_starts_with($ws->sent[0], "HTTP/1.1 101 ") || $ws->maxPackageSize !== 65536) {
    throw new \RuntimeException("Missing handshake or read limit");
}
foreach (['{"type":"edit","messageId":" m ","clientId":" c "}', '{', '[]', '{}', '{"type":"call"}',
    '{"type":"edit","text":"hello","messageId":"m"}'] as $raw) {
    ($ws->onMessage)($ws, $raw);
}
if ($ws->sent[1]["messageId"] !== "m" || $ws->sent[1]["clientId"] !== "c" || $ws->sent[1]["error"] !== "failed"
    || $ws->sent[2]["clientId"] !== null || $ws->sent[3]["error"] !== "failed" || $ws->sent[4]["error"] !== "call failed"
    || $ws->sent[5]["type"] !== "ack" || $ws->sent[5]["clientId"] !== "stored") {
    throw new \RuntimeException("Unexpected acknowledgement or error");
}
$redis->batch = [STREAM => [
    "1-0" => ["payload" => '{"type":"message","chatId":"room"}'],
    "1-1" => ["demo" => "unknown", "payload" => '{"type":"message","chatId":"room"}'],
    "2-0" => ["demo" => "false", "payload" => "{"],
    "2-1" => ["demo" => "false", "payload" => '{"chatId":["room"]}'],
    "2-2" => ["demo" => "false"],
    "3-0" => ["demo" => "true", "payload" => '{"type":"message","chatId":"room"}'],
    "4-0" => ["demo" => "false", "payload" => '{"type":"message","chatId":"room","senderId":"viewer"}'],
], CALL_STREAM => ["5-0" => ["demo" => "false", "payload" => '{"chatId":"room","frame":{"kind":"roster"}}']]];
$poll($redis);
if (count($ws->sent) !== 8 || !$ws->sent[6]["message"]["mine"] || empty($ws->sent[7]["selfSessionId"])) {
    throw new \RuntimeException("Stream escaped its room or missed the recipient");
}
$db->chats->rows = [];
unset($redis->batch[STREAM]);
$poll($redis);
if (!$ws->closed || count($ws->sent) !== 8 || $timers->getTimerCount() !== 0) throw new \RuntimeException("Session not removed");
[$join, $leave] = $redis->presence;
if ($join !== ["activities:chat:presence:real:room", "join", "viewer", $leave[3]] || $leave[1] !== "leave") {
    throw new \RuntimeException("Presence mismatch");
}
$db->chats->rows = [["id" => "event:one+two", "ownerUserId" => "viewer"]];
$ws = $open("userId=viewer&chatId=event%3Aone+two&chatId=other");
$ws->close();
if ($redis->presence[2][0] !== "activities:chat:presence:real:event:one+two") {
    throw new \RuntimeException("Lost literal plus in room id");
}
$db->chats->rows = [["id" => "room", "ownerUserId" => "viewer"]];
$slow = $open("chatId=room");
$fast = $open("chatId=room");
($slow->onBufferFull)($slow);
$redis->batch = [STREAM => [
    "6-0" => ["demo" => "false", "payload" => '{"type":"message","chatId":"room","text":"retained"}'],
]];
$poll($redis);
if (!$slow->closed || count($slow->sent) !== 1 || $fast->closed || $fast->sent[1]["message"]["text"] !== "retained") {
    throw new \RuntimeException("A stalled socket affected the other connection");
}
$fast->close();
$db->chats->rows = [["id" => "0", "ownerUserId" => "viewer"]];
$ws = $open("chatId=0");
$protocol = $ws->protocol;
$protocol::input("\x81", $ws);
if ($ws->closed) throw new \RuntimeException("Partial text frame rejected");
$protocol::input("\x82\x80\x00\x00\x00\x00", $ws);
if (!$ws->closed || $timers->getTimerCount() !== 0) throw new \RuntimeException("Binary frame accepted");
$ctx = new Context($app, new Request("GET /ws?sessionKind=demo HTTP/1.1\r\nHost: local\r\n\r\n"), $ws);
$one = uuid();
$two = uuid();
presence($ctx, "room", "join", "u:b", $one);
presence($ctx, "room", "join", "u:b", $two);
presence($ctx, "room", "leave", "u:b", $one);
if (end($redis->presence)[0] !== "activities:chat:presence:demo:room"
    || presence($ctx, "room", "offline", "a", "u:b", "c") !== ["a", "c"]) {
    throw new \RuntimeException("Lost the other live socket");
}
presence($ctx, "room", "leave", "u:b", $two);
if (presence($ctx, "room", "offline", "u:b") !== ["u:b"]) throw new \RuntimeException("Kept stale viewer");
foreach (["failQueue", "failExec"] as $failure) {
    $redis->$failure = true;
    try {
        presence($ctx, "room", "offline", "u:b");
        throw new \RuntimeException("Ignored transaction failure");
    } catch (\RedisException) {}
    if ($redis->inTransaction) throw new \RuntimeException("Transaction leaked");
    $redis->$failure = false;
}
$db->chats->rows = [["id" => "room", "ownerUserId" => "viewer"]];
$profile = getenv("SPRING_PROFILES_ACTIVE");
$origins = getenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS");
try {
    putenv("SPRING_PROFILES_ACTIVE=prod");
    putenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS");
    $first = $open("chatId=room", "Upgrade: websocket\r\nOrigin: https://localhost\r\n");
    $second = $open("chatId=room");
    $first->close();
    $redis->batch = [STREAM => ["6-0" => ["demo" => "false", "payload" => '{"type":"message","chatId":"room","text":"retained"}']]];
    $poll($redis);
    if (count($first->sent) !== 1 || end($second->sent)["message"]["text"] !== "retained" || $timers->getTimerCount() !== 2) {
        throw new \RuntimeException("Closing a peer interrupted delivery");
    }
    $second->close();
    $redis->failQueue = $redis->failLeave = true;
    $ws = $open("chatId=room");
    $clients = (new \ReflectionProperty($rooms, "clients"))->getValue($rooms);
    $active = $clients["false:room"][$ws->id][2];
    (new \ReflectionProperty($active, "joined"))->setValue($active, true);
    $ws->close();
    if ($timers->getTimerCount() !== 0 || $redis->inTransaction) throw new \RuntimeException("Cleanup during Redis outage failed");
} finally {
    putenv("SPRING_PROFILES_ACTIVE" . ($profile === false ? "" : "=$profile"));
    putenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS" . ($origins === false ? "" : "=$origins"));
}
echo "PASS websocket handshake, acknowledgements, stream isolation and cleanup\n";
