<?php
declare(strict_types=1);
namespace MyScoutee;
const CALL_STREAM = "activities:chat:calls";
final class ChatCall
{
    private string $session;
    private int $minute = 0,
        $count = 0;
    private bool $joined = false;
    private bool $closed = false;
    private static float $deadline = 0;
    private static bool $up = false;
    public function __construct(private Context $ctx, private array $user, private string $cid)
    {
        $this->session = uuid();
    }
    private static function available(): bool
    {
        if (microtime(true) < self::$deadline) {
            return self::$up;
        }
        self::$deadline = microtime(true) + 5;
        self::$up = false;
        $host = getenv("CHAT_CALL_STUN_HEALTH_HOST") ?: "stun";
        $socket = @stream_socket_client("udp://" . $host . ":3478", $errno, $error, 0.8);
        if (!$socket) {
            return false;
        }
        try {
            stream_set_timeout($socket, 0, 800000);
            $request = hex2bin("000100002112a442") . random_bytes(12);
            if (fwrite($socket, $request) !== 20) {
                return false;
            }
            $response = fread($socket, 2048);
            return self::$up =
                $response !== false &&
                strlen($response) >= 20 &&
                substr($response, 0, 2) === "\x01\x01" &&
                unpack("n", substr($response, 2, 2))[1] <= strlen($response) - 20 &&
                substr($response, 4, 16) === substr($request, 4);
        } finally {
            fclose($socket);
        }
    }
    private function nodes(): array
    {
        $urls = array_filter(array_map("trim", explode(",", getenv("CHAT_CALL_STUN_URLS") ?: "")));
        $default = !$urls;
        if ($default) {
            $authority = $this->ctx->request->header("host", "");
            if (!preg_match('/^[A-Za-z0-9.\[\]:-]+$/D', $authority)) {
                return [];
            }
            $host = parse_url("http://" . $authority, PHP_URL_HOST);
            if (!is_string($host) || trim($host, "[]") === "") {
                return [];
            }
            $urls[] = "stun:" . $host . ":" . (getenv("CHAT_CALL_STUN_PORT") ?: 3478);
        }
        $nodes = [];
        foreach ($urls as $url) {
            if (!preg_match('/^stuns?:[A-Za-z0-9.\[\]:-]+$/D', $url)) {
                return [];
            }
            $nodes[] = ["id" => "owned-" . count($nodes), "label" => $default ? "MyScoutee" : $url, "urls" => [$url]];
        }
        return $nodes;
    }
    private static function validId(mixed $id): bool
    {
        return is_string($id) && preg_match('/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/D', $id);
    }

    private function transition(?array $room, array $data): ?array
    {
        $action = $data["action"] ?? "";
        $uid = $this->user["userId"];
        $moderator = isChatAdmin($this->user);
        $packets = [];
        $send = function (string $kind, ?array $targets = null, ?string $sender = null, ?string $except = null,
            ?string $payload = null) use (&$room, &$packets) {
            $frame = [
                "type" => "call", "chatId" => $this->cid, "kind" => $kind, "callId" => $room["id"],
                "video" => $room["video"], "nodeId" => $room["node"], "epoch" => $room["epoch"],
                "senderSessionId" => $sender, "data" => $payload,
            ];
            if ($kind === "roster") $frame["participants"] = $room["participants"];
            $packet = ["chatId" => $this->cid, "frame" => $frame];
            if ($targets !== null) $packet["targets"] = $targets;
            if ($except !== null) $packet["except"] = $except;
            $packets[] = $packet;
        };
        $members = static function () use (&$room) {
            return array_fill_keys(array_column($room["participants"], "sessionId"), true);
        };
        if ($action === "configuration") {
            $packets[] = [
                "chatId" => $this->cid, "targets" => [$this->session => true],
                "frame" => ["type" => "call", "chatId" => $this->cid, "kind" => $action,
                    "nodes" => $data["nodes"], "available" => $data["available"]],
            ];
            if ($room) $send("invite", [$this->session => true]);
            return ["read", $room, $packets];
        }
        $id = $data["callId"] ?? null;
        if ($action !== "disconnect" && (!self::validId($id) || ($room && $room["id"] !== $id))) return null;
        $created = !$room;
        $indices = array_flip(array_column($room["participants"] ?? [], "sessionId"));
        $me = $indices[$this->session] ?? null;
        if ($action === "join") {
            $client = $data["clientId"] ?? null;
            $bundle = $data["bundle"] ?? null;
            if (!self::validId($client) || !is_string($bundle) || strlen($bundle) > 8192
                || !preg_match('/^[a-zA-Z0-9+\/]+={0,2}$/D', $bundle)) return null;
            $video = $data["video"] ?? false;
            if (!is_bool($video)) return null;
            $room ??= ["id" => $id, "node" => $data["nodeId"], "video" => $video, "epoch" => 0,
                "participants" => [], "muted" => []];
            if ($room["node"] !== $data["nodeId"] || ($me === null && count($indices) >= 16)) return null;
            foreach ($room["participants"] as $index => $p) {
                if ($index !== $me && $p["clientId"] === $client) return null;
            }
            $participant = ["sessionId" => $this->session, "userId" => $uid, "clientId" => $client,
                "bundle" => $bundle, "video" => $video, "moderator" => $moderator];
            if ($me === null) {
                $room["participants"][] = $participant;
            } else {
                foreach ($participant as $key => $value) {
                    if ($room["participants"][$me][$key] !== $value) return null;
                }
            }
        } elseif ($room && $action === "decline") {
            $send("declined", $members(), $this->session);
            return ["read", $room, $packets];
        } elseif ($me === null) {
            return null;
        } elseif ($action === "leave" || $action === "disconnect") {
            array_splice($room["participants"], $me, 1);
            if (!$room["participants"]) {
                $send("ended");
                return ["delete", $room, $packets];
            }
        } else {
            $targetId = $data["targetSessionId"] ?? null;
            $target = is_string($targetId) ? ($indices[$targetId] ?? null) : null;
            if ($action === "mute") {
                if (!$moderator || $target === null || !is_bool($data["muted"] ?? null)) return null;
                $peer = $room["participants"][$target]["userId"];
                if ($peer === $uid) return null;
                $room["muted"][$peer] = $data["muted"];
            } else {
                $payload = $data["data"] ?? null;
                if (!is_string($payload) || strlen(mb_convert_encoding($payload, "UTF-16LE", "UTF-8")) > 2 * 49152) return null;
                if ($action === "commit") {
                    if ($me !== 0 || ($data["epoch"] ?? null) !== $room["epoch"]) return null;
                    $room["epoch"]++;
                    $send("mls", $members(), $this->session, $this->session, $payload);
                    $send("committed", [$this->session => true]);
                    return ["save", $room, $packets];
                }
                if ($action !== "signal" || $target === null || $target === $me) return null;
                $send("signal", $members(), $this->session, $this->session, $payload);
                return ["refresh", $room, $packets];
            }
        }
        foreach ($room["participants"] as $i => $p) {
            $room["participants"][$i]["mutedByAdmin"] = $room["muted"][$p["userId"]] ?? false;
        }
        $send("roster", $members());
        if ($created) $send("invite", null, $this->session, $this->session);
        return ["save", $room, $packets];
    }

    private function dispatch(array $data): bool
    {
        $demo = $this->ctx->demo ? "true" : "false";
        $key = "call:" . $demo . ":" . $this->cid;
        $redis = $this->ctx->server->redis;
        for ($attempt = 0; $attempt < 16; $attempt++) {
            if (!$redis->watch($key)) return false;
            $queued = false;
            $finished = false;
            try {
                $stored = $redis->get($key);
                $change = $this->transition($stored === false ? null : json_decode($stored, true, flags: JSON_THROW_ON_ERROR), $data);
                if (!$change) return false;
                [$operation, $room, $packets] = $change;
                $floor = ((int) $redis->time()[0] - 30) * 1000 . "-0";
                if (!$redis->multi()) return false;
                $queued = true;
                if ($operation === "save") {
                    $room["muted"] = (object) $room["muted"];
                    $redis->set($key, json_encode($room, JSON_THROW_ON_ERROR), ["ex" => 7200]);
                } elseif ($operation === "delete") {
                    $redis->del($key);
                } elseif ($operation === "refresh") {
                    $redis->expire($key, 7200);
                }
                foreach ($packets as $packet) {
                    $redis->rawCommand("XADD", CALL_STREAM, "MINID", "~", $floor, "*",
                        "payload", json_encode($packet, JSON_THROW_ON_ERROR), "demo", $demo);
                }
                $redis->expire(CALL_STREAM, 45);
                $result = $redis->exec();
                $finished = true;
                if ($result !== false) return !in_array(false, $result, true);
            } finally {
                if (!$finished) {
                    if ($queued) $redis->discard();
                    else $redis->unwatch();
                }
            }
        }
        return false;
    }

    public function receive(mixed $data): bool
    {
        $minute = intdiv(time(), 60);
        if ($minute !== $this->minute) {
            $this->minute = $minute;
            $this->count = 0;
        }
        if ($this->closed || ++$this->count > 512 || !is_array($data) || ($data["action"] ?? null) === "disconnect") {
            return false;
        }
        requireChat($this->ctx->db, $this->user, $this->cid);
        $action = $data["action"] ?? "";
        if (in_array($action, ["configuration", "join"], true)) {
            $nodes = $this->nodes();
            if (!$nodes) {
                return false;
            }
            $up = self::available();
            if ($action === "configuration") {
                $data = ["action" => $action, "available" => $up, "nodes" => $nodes];
            } elseif (!$up || !in_array($data["nodeId"] ?? null, array_column($nodes, "id"), true)) {
                return false;
            }
        }
        $ok = $this->dispatch($data);
        if ($ok && in_array($action, ["join", "leave"], true)) {
            $this->joined = $action === "join";
        }
        return $ok;
    }
    public function close(): void
    {
        if ($this->closed) {
            return;
        }
        $this->closed = true;
        if ($this->joined) {
            $this->dispatch(["action" => "disconnect"]);
        }
    }
    public function frame(array $packet): ?array
    {
        if (
            $this->closed ||
            ($packet["except"] ?? null) === $this->session ||
            (isset($packet["targets"]) && empty($packet["targets"][$this->session]))
        ) {
            return null;
        }
        requireChat($this->ctx->db, $this->user, $this->cid);
        $frame = $packet["frame"];
        if ($frame["kind"] === "roster") {
            $frame["selfSessionId"] = $this->session;
        }
        return $frame;
    }
}
