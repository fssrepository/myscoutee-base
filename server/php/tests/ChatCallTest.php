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
    public string $error = "", $demo = "false";
    public string|false $room = false, $updated = false;
    public array $sent = [], $events = [], $pending = [];
    public bool $watching = false;
    public ?\Closure $conflict = null;
    public function __construct() {}
    public function watch(string|array $key, string ...$other_keys): bool
    {
        if ($key !== "call:$this->demo:room" || $this->watching) throw new \RuntimeException("Watch mismatch");
        if ($this->error === "watch") return false;
        $this->watching = true;
        return true;
    }
    public function unwatch(): bool { $this->watching = false; return true; }
    public function get(string $key): mixed
    {
        if ($this->error === "offline") throw new \RedisException("offline");
        return $this->room;
    }
    public function time(): array { return ["1000", "0"]; }
    public function multi(int $value = \Redis::MULTI): \Redis|false
    {
        if ($this->error === "multi") return false;
        $this->updated = $this->room;
        $this->pending = [];
        return $this;
    }
    public function set(string $key, mixed $value, mixed $options = null): \Redis
    {
        if ($options !== ["ex" => 7200]) throw new \RuntimeException("Wrong room TTL");
        $this->updated = $value;
        return $this;
    }
    public function del(string|array $key, string ...$other_keys): \Redis
    {
        $this->updated = false;
        return $this;
    }
    public function rawCommand(string $command, mixed ...$args): mixed
    {
        if ($this->error === "queue") throw new \RedisException("queue");
        if ($command !== "XADD" || array_slice($args, 0, 6) !== [CALL_STREAM, "MINID", "~", "970000-0", "*", "payload"]
            || array_slice($args, 7) !== ["demo", $this->demo]) throw new \RuntimeException("Wrong delivery arguments");
        $this->pending[] = json_decode($args[6], true, flags: JSON_THROW_ON_ERROR);
        return $this;
    }
    public function expire(string $key, int $timeout, ?string $mode = null): \Redis
    {
        if ($timeout !== ($key === CALL_STREAM ? 45 : 7200)) throw new \RuntimeException("Unexpected expiry");
        return $this;
    }
    public function discard(): bool { return $this->unwatch(); }
    public function exec(): array|false
    {
        $this->watching = false;
        if ($this->conflict) {
            ($this->conflict)();
            return false;
        }
        if ($this->error === "exec") return [false];
        $this->room = $this->updated;
        array_push($this->events, ...$this->pending);
        $this->sent = end($this->events)["frame"];
        return [true];
    }
};
$health = getenv("CHAT_CALL_STUN_HEALTH_HOST");
$urls = getenv("CHAT_CALL_STUN_URLS");
$port = getenv("CHAT_CALL_STUN_PORT");
try {
    putenv("CHAT_CALL_STUN_HEALTH_HOST=");
    putenv("CHAT_CALL_STUN_URLS=");
    putenv("CHAT_CALL_STUN_PORT=3479");
    $config = ["action" => "configuration"];
    $id = uuid();
    $join = ["action" => "join", "nodeId" => "owned-0", "callId" => $id, "clientId" => uuid(), "bundle" => "AQ=="];
    foreach (["", "[]:8080", "bad/path", "example:99999", "[::1]:8080"] as $host) {
        $request = new \Workerman\Protocols\Http\Request("GET /ws HTTP/1.1\r\nHost: $host\r\n\r\n");
        $call = new ChatCall(new Context($ctx->server, $request, $ctx->connection), $user, "room");
        if ($host !== "[::1]:8080" && $call->receive($config)) {
            throw new \RuntimeException("Allowed invalid host $host");
        }
    }
    $deadline = new \ReflectionProperty(ChatCall::class, "deadline");
    foreach (["connect", "write", "read", "short", "length", "type", "transaction", ""] as $failure) {
        if ($failure === "read") putenv("CHAT_CALL_STUN_HEALTH_HOST=mock");
        CallSocket::$failure = $failure;
        $deadline->setValue(null, 0.0);
        if (!$call->receive($config) || $redis->sent["available"] !== ($failure === "")
            || $redis->sent["nodes"][0]["urls"] !== ["stun:[::1]:3479"]
            || ($failure !== "" && $call->receive($join))) {
            throw new \RuntimeException("Wrong availability after '$failure'");
        }
    }
    putenv("CHAT_CALL_STUN_PORT=");
    if (!$call->receive($config) || $redis->sent["nodes"][0]["urls"] !== ["stun:[::1]:3478"]) {
        throw new \RuntimeException("Missing default STUN port");
    }
    putenv("CHAT_CALL_STUN_URLS=stun:first, ,stuns:second");
    if (!$call->receive($config) || $redis->sent["nodes"][1]["id"] !== "owned-1"
        || $call->receive(["action" => "join"]) || !$call->receive($join) || CallSocket::$probes !== 8) {
        throw new \RuntimeException("Wrong node selection or probe cache");
    }
    $call->close();
    if ($redis->sent["kind"] !== "ended") {
        throw new \RuntimeException("Missing call disconnect");
    }
    $redis->sent = [];
    $call->close();
    if ($call->receive(["action" => "signal"]) || $call->frame(["frame" => ["kind" => "signal"]]) !== null || $redis->sent) {
        throw new \RuntimeException("Closed session remained active");
    }
    $call = new ChatCall($ctx, $user, "room");
    if (!$call->receive($join) || !$call->receive(["action" => "leave", "callId" => $id])) {
        throw new \RuntimeException("Unable to leave the call");
    }
    $call->close();
    $call = new ChatCall($ctx, $user, "room");
    putenv("CHAT_CALL_STUN_URLS=stun:first,https://invalid");
    if ($redis->sent["kind"] !== "ended" || $call->receive($config)
        || $call->receive(null) || $call->receive(["action" => "disconnect"])) {
        throw new \RuntimeException("Invalid call action or configuration accepted");
    }
    $count = new \ReflectionProperty($call, "count");
    $count->setValue($call, 512);
    if ($call->receive(["action" => "signal"])) {
        throw new \RuntimeException("Rate limit exceeded");
    }
    (new \ReflectionProperty($call, "minute"))->setValue($call, 1);
    if ($call->receive(["action" => "signal"]) || $count->getValue($call) !== 1) {
        throw new \RuntimeException("Wrong transition or stale rate limit");
    }
    $redis->error = "offline";
    try {
        $call->receive(["action" => "signal"]);
        throw new \RuntimeException("Suppressed Redis failure");
    } catch (\RedisException) {}
} finally {
    putenv("CHAT_CALL_STUN_HEALTH_HOST" . ($health === false ? "" : "=$health"));
    putenv("CHAT_CALL_STUN_URLS" . ($urls === false ? "" : "=$urls"));
    putenv("CHAT_CALL_STUN_PORT" . ($port === false ? "" : "=$port"));
}
echo "PASS mock STUN discovery, join, rate limit and disconnect\n";

function verifyTransition(bool $valid): void
{
    if (!$valid) throw new \RuntimeException("Unexpected call transition on line " . debug_backtrace()[0]["line"]);
}
$dispatch = new \ReflectionMethod(ChatCall::class, "dispatch");
$sessionId = new \ReflectionProperty(ChatCall::class, "session");
$host = new ChatCall($ctx, ["userId" => "a", "hostTier" => "admin"], "room");
$peer = new ChatCall($ctx, ["userId" => "b"], "room");
$other = new ChatCall($ctx, ["userId" => "c"], "room");
$a = $sessionId->getValue($host);
$b = $sessionId->getValue($peer);
$c = $sessionId->getValue($other);
$send = fn(ChatCall $call, array $data) => $dispatch->invoke($call, $data + ["callId" => $id]);
$second = ["clientId" => uuid()] + $join;
$redis->demo = "true";
$demoCtx = snapshotContext($user, "/ws?sessionKind=demo");
$demoCtx->server->redis = $redis;
$demo = new ChatCall($demoCtx, $user, "room");
foreach (["watch", "multi", "exec"] as $failure) {
    $redis->error = $failure;
    verifyTransition(!$send($demo, $join) && !$redis->watching && !$redis->room);
}
$redis->demo = "false";
$redis->error = "queue";
try {
    $send($host, $join);
    throw new \RuntimeException("Suppressed queue failure");
} catch (\RedisException) {}
verifyTransition(!$redis->watching && !$redis->room);
$redis->error = "";
$redis->events = [];
verifyTransition(!(new ChatCall($ctx, $user, "room"))->receive([]) && !$send($host, ["action" => "decline"]));
verifyTransition(!$dispatch->invoke($host, []) && !$dispatch->invoke($host, ["action" => "join", "callId" => $id]));
verifyTransition(!$send($host, ["clientId" => uuid(), "action" => "join"]));
foreach ([["video" => "true"], ["callId" => 1], ["clientId" => "bad"], ["bundle" => 1], ["bundle" => "!"], ["bundle" => str_repeat("a", 8193)]] as $bad) {
    verifyTransition(!$send($host, $bad + $join));
}
$join["video"] = true;
verifyTransition($send($host, $join));
verifyTransition(array_column(array_column($redis->events, "frame"), "kind") === ["roster", "invite"]);
verifyTransition($redis->events[1]["except"] === $a);
verifyTransition($send($host, $join) && !$send($host, $second) && !$send($peer, $join));
verifyTransition(!$send($peer, ["nodeId" => "owned-1"] + $second) && !$send($peer, ["callId" => uuid()] + $second));
verifyTransition($send($peer, ["action" => "configuration", "nodes" => [], "available" => true]));
verifyTransition(end($redis->events)["targets"] === [$b => true]);
verifyTransition($send($peer, ["action" => "decline"]) && end($redis->events)["targets"] === [$a => true]);
$redis->events = [];
$redis->conflict = function () use ($redis, $other, $join) {
    $transition = new \ReflectionMethod(ChatCall::class, "transition");
    [, $room] = $transition->invoke($other, json_decode($redis->room, true), ["clientId" => uuid()] + $join);
    $redis->room = json_encode($room, JSON_THROW_ON_ERROR);
    $redis->conflict = null;
};
verifyTransition($send($peer, $second) && count($redis->events) === 1);
verifyTransition(array_column($redis->sent["participants"], "userId") === ["a", "c", "b"]);
$mute = ["action" => "mute", "targetSessionId" => $b, "muted" => true];
foreach ([["muted" => null], ["targetSessionId" => $a], ["targetSessionId" => "gone"]] as $bad) {
    verifyTransition(!$send($host, $bad + $mute));
}
verifyTransition(!$send($other, $mute));
verifyTransition(!$send($host, ["action" => "mute", "targetSessionId" => $b]));
verifyTransition(!$send($host, ["action" => "commit", "data" => "opaque"]));
verifyTransition(!$send($host, ["action" => "signal", "targetSessionId" => $b]));
foreach ([true, false] as $muted) {
    verifyTransition($send($host, ["muted" => $muted] + $mute));
    verifyTransition($redis->sent["participants"][2]["mutedByAdmin"] === $muted);
}
$commit = ["action" => "commit", "epoch" => 0, "data" => "opaque"];
verifyTransition(!$send($peer, $commit) && $send($host, $commit) && !$send($host, $commit));
verifyTransition($redis->sent["kind"] === "committed" && $redis->sent["epoch"] === 1);
$signal = ["action" => "signal", "targetSessionId" => $a, "data" => str_repeat("a", 49152)];
verifyTransition($send($peer, $signal) && end($redis->events)["except"] === $b);
verifyTransition(array_keys(end($redis->events)["targets"]) === [$a, $c, $b]);
foreach ([["targetSessionId" => $b], ["targetSessionId" => "gone"], ["data" => null],
    ["data" => $signal["data"] . "x"], ["action" => "invalid"]] as $bad) {
    verifyTransition(!$send($peer, $bad + $signal));
}
verifyTransition($send($peer, ["action" => "disconnect"]) && !$send($peer, $signal));
verifyTransition($send($other, ["action" => "leave"]) && $send($host, ["action" => "disconnect"]));
verifyTransition(!$redis->room && $redis->sent["kind"] === "ended" && !$redis->watching);
$redis->conflict = static function () {};
verifyTransition(!$send($host, $join) && !$redis->room);
$redis->conflict = null;
for ($i = 0; $i < 16; ++$i) {
    verifyTransition($send(new ChatCall($ctx, $user, "room"), ["clientId" => uuid()] + $join));
}
verifyTransition(!$send($host, $join) && count($redis->sent["participants"]) === 16);
echo "PASS native membership, concurrent join, moderation, capacity and stale calls\n";
