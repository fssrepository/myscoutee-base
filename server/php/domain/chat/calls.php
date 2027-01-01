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
    private function dispatch(array $data): bool
    {
        static $lua = null,
            $sha = null;
        $lua ??= file_get_contents(dirname(__DIR__, 3) . "/resources/chat/call.lua");
        $sha ??= sha1($lua);
        $u = $this->user;
        $admin = isChatAdmin($u);
        $demo = $this->ctx->demo ? "true" : "false";
        $params = [
            "call:" . $demo . ":" . $this->cid,
            CALL_STREAM,
            $demo,
            $this->cid,
            $this->session,
            $u["userId"],
            $admin ? "true" : "false",
            json_encode($data, JSON_THROW_ON_ERROR),
        ];
        $redis = $this->ctx->server->redis;
        try {
            $result = $redis->evalSha($sha, $params, 2);
        } catch (\RedisException $e) {
            if (!str_contains($e->getMessage(), "NOSCRIPT")) {
                throw $e;
            }
            $result = false;
        }
        if ($result === false) {
            $result = $redis->eval($lua, $params, 2);
        }
        return $result === 1;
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
