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

final class CallSocket
{
    public static string $failure = "";
    public static int $probes = 0;
    public string $request;
}
function stream_socket_client(string $address, &$errno, &$error, float $timeout): CallSocket|false
{
    CallSocket::$probes++;
    return CallSocket::$failure === "connect" ? false : new CallSocket();
}
function stream_set_timeout(CallSocket $socket, int $seconds, int $microseconds): bool { return true; }
function fwrite(CallSocket $socket, string $request): int
{
    $socket->request = $request;
    return CallSocket::$failure === "write" ? 0 : strlen($request);
}
function fread(CallSocket $socket, int $length): string|false
{
    $reply = "\x01\x01" . substr($socket->request, 2);
    return match (CallSocket::$failure) {
        "read" => false,
        "short" => substr($reply, 0, 19),
        "length" => substr_replace($reply, "\x01", 3, 1),
        "type" => $socket->request,
        "transaction" => substr_replace($reply, ~$reply[8], 8, 1),
        default => $reply,
    };
}
function fclose(CallSocket $socket): bool { return true; }
function time(): int { return 120; }

$rows->failed = false;
$rows->rows = [["id" => "room", "ownerUserId" => "viewer"]];
$redis = $ctx->server->redis = new class extends \Redis {
    public string $error = "NOSCRIPT";
    public array $sent = [];
    public int $result = 1;
    public function __construct() {}
    public function evalSha(string $sha1, array $args = [], int $num_keys = 0): mixed
    {
        if ($this->error !== "") {
            throw new \RedisException($this->error);
        }
        if ($num_keys !== 2 || array_slice($args, 0, 4) !== ["call:false:room", CALL_STREAM, "false", "room"]
            || array_slice($args, 5, 2) !== ["viewer", "false"]) {
            throw new \RuntimeException("Wrong call stream or sender");
        }
        $this->sent = json_decode($args[7], true, flags: JSON_THROW_ON_ERROR);
        return $this->result;
    }
    public function eval(string $script, array $args = [], int $num_keys = 0): mixed
    {
        $this->error = "";
        return $this->evalSha(sha1($script), $args, $num_keys);
    }
};
$urls = getenv("CHAT_CALL_STUN_URLS");
$port = getenv("CHAT_CALL_STUN_PORT");
try {
    putenv("CHAT_CALL_STUN_URLS=");
    putenv("CHAT_CALL_STUN_PORT=3479");
    $config = ["action" => "configuration"];
    $join = ["action" => "join", "nodeId" => "owned-0"];
    foreach (["", "[]:8080", "bad/path", "[::1]:8080"] as $host) {
        $request = new \Workerman\Protocols\Http\Request("GET /ws HTTP/1.1\r\nHost: $host\r\n\r\n");
        $call = new ChatCall(new Context($ctx->server, $request, $ctx->connection), $user, "room");
        if ($host !== "[::1]:8080" && $call->receive($config)) {
            throw new \RuntimeException("Allowed invalid host $host");
        }
    }
    $deadline = new \ReflectionProperty(ChatCall::class, "deadline");
    foreach (["connect", "write", "read", "short", "length", "type", "transaction", ""] as $failure) {
        CallSocket::$failure = $failure;
        $deadline->setValue(null, 0.0);
        if (!$call->receive($config) || $redis->sent["available"] !== ($failure === "")
            || $redis->sent["nodes"][0]["urls"] !== ["stun:[::1]:3479"]
            || ($failure !== "" && $call->receive($join))) {
            throw new \RuntimeException("Wrong availability after '$failure'");
        }
    }
    putenv("CHAT_CALL_STUN_URLS=stun:first, ,stuns:second");
    if (!$call->receive($config) || $redis->sent["nodes"][1]["id"] !== "owned-1"
        || $call->receive(["action" => "join"]) || !$call->receive($join) || CallSocket::$probes !== 8) {
        throw new \RuntimeException("Wrong node selection or probe cache");
    }
    $call->close();
    if ($redis->sent["action"] !== "disconnect") {
        throw new \RuntimeException("Missing call disconnect");
    }
    $redis->sent = [];
    $call->close();
    if ($call->receive(["action" => "signal"]) || $call->frame(["frame" => ["kind" => "signal"]]) !== null || $redis->sent) {
        throw new \RuntimeException("Closed session remained active");
    }
    $call = new ChatCall($ctx, $user, "room");
    if (!$call->receive($join) || !$call->receive(["action" => "leave"])) {
        throw new \RuntimeException("Unable to leave the call");
    }
    $call->close();
    $call = new ChatCall($ctx, $user, "room");
    putenv("CHAT_CALL_STUN_URLS=stun:first,https://invalid");
    if ($redis->sent["action"] !== "leave" || $call->receive($config)
        || $call->receive(null) || $call->receive(["action" => "disconnect"])) {
        throw new \RuntimeException("Invalid call action or configuration accepted");
    }
    $count = new \ReflectionProperty($call, "count");
    $count->setValue($call, 512);
    if ($call->receive(["action" => "signal"])) {
        throw new \RuntimeException("Rate limit exceeded");
    }
    (new \ReflectionProperty($call, "minute"))->setValue($call, 1);
    $redis->result = 0;
    if ($call->receive(["action" => "signal"]) || $count->getValue($call) !== 1) {
        throw new \RuntimeException("Wrong transition or stale rate limit");
    }
    $redis->error = "offline";
    try {
        $call->receive(["action" => "signal"]);
        throw new \RuntimeException("Suppressed Redis failure");
    } catch (\RedisException) {}
} finally {
    putenv("CHAT_CALL_STUN_URLS" . ($urls === false ? "" : "=$urls"));
    putenv("CHAT_CALL_STUN_PORT" . ($port === false ? "" : "=$port"));
}
echo "PASS mock STUN discovery, join, rate limit and disconnect\n";
