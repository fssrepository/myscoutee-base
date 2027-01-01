<?php
declare(strict_types=1);
namespace MyScoutee;

use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Websocket;
use Workerman\Timer;

require_once __DIR__ . "/calls.php";
// Workerman normally decodes both text and binary messages to the same PHP string.
final class ChatWebsocket extends Websocket
{
    public static function input(string $buffer, TcpConnection $connection): int
    {
        if ($buffer !== "" && (ord($buffer[0]) & 0x0f) === 2) {
            $connection->close();
            return 0;
        }
        return parent::input($buffer, $connection);
    }
}

final class Rooms
{
    private array $clients = [];
    private ?int $timer = null;
    private array $cursors = [];
    private function poll(\Redis $redis): void
    {
        $batches = $redis->xRead($this->cursors, 100);
        foreach ($batches ?: [] as $name => $rows) {
            foreach ($rows as $id => $row) {
                $this->cursors[$name] = (string) $id;
                $mode = $row["demo"] ?? null;
                if (!in_array($mode, ["true", "false"], true)) continue;
                $e = json_decode($row["payload"] ?? "", true);
                if (!is_string($e["chatId"] ?? null)) continue;
                $room = $mode . ":" . $e["chatId"];
                $variants = [];
                foreach ($this->clients[$room] ?? [] as [$connection, $uid, $call]) {
                    if ($name === CALL_STREAM) {
                        try {
                            $frame = $call->frame($e);
                        } catch (Rejected | \MongoDB\Driver\Exception\Exception) {
                            $connection->close();
                            continue;
                        }
                        if ($frame) {
                            $connection->send(json_encode($frame));
                        }
                        continue;
                    }
                    $encoded = $this->encodeFrame($e, $uid, $variants);
                    if ($encoded !== null) {
                        $connection->send($encoded);
                    }
                }
            }
        }
    }
    private function encodeFrame(array $event, string $uid, array &$variants): ?string
    {
        if (isset($event["recipientIds"]) && ($event["recipientIds"][$uid] ?? false) !== true) {
            return null;
        }
        $mine = $uid === ($event["senderId"] ?? null);
        $custom = $event["viewerMessages"][$uid] ?? null;
        $key = $custom === null ? (int) $mine : "viewer:" . $uid;
        return $variants[$key] ??= json_encode(
            $this->frame($event, $mine, $custom),
            JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES,
        );
    }

    private function socketFrame(string $kind, string $cid): array
    {
        return ["type" => $kind, "chatId" => $cid, "read" => null, "typing" => null, "message" => null,
            "messageId" => null, "clientId" => null, "error" => null];
    }

    private function frame(array $e, bool $mine, ?array $custom): array
    {
        $kind = $e["type"];
        $frame = $this->socketFrame($kind, $e["chatId"]);
        if ($kind === "read" || $kind === "typing") {
            $data = [
                "userId" => $e["senderId"],
                "userInitials" => $e["senderInitials"],
                "userGender" => $e["senderGender"],
            ];
            $frame[$kind] =
                $data +
                ($kind === "read"
                    ? [
                        "userImageUrl" => $e["senderImageUrl"],
                        "messageIds" => $e["messageIds"],
                        "readAtIso" => $e["readAtIso"],
                        "unread" => $e["unread"],
                    ]
                    : ["userName" => $e["senderName"], "typing" => $e["typing"]]);
        } elseif ($custom !== null) {
            $frame["message"] = $custom;
        } else {
            unset($e["type"], $e["chatId"], $e["recipientIds"], $e["viewerMessages"]);
            $e["mine"] = $mine;
            $frame["message"] = $e;
        }
        return $frame;
    }

    private function receive(Context $ctx, array $u, string $cid, array $data): ?array
    {
        $action = strtolower(text($data, "type"));
        if ($action === "typing" || $action === "read") {
            [$chat, $copies, , $u] = requireChat($ctx->db, $u, $cid);
            if ($action === "typing") {
                $name = text($u, "name");
                if ($name === "") $name = $u["userId"];
                publish($ctx, [
                    "type" => "typing",
                    "chatId" => $cid,
                    "senderId" => $u["userId"],
                    "senderName" => $name,
                    "senderInitials" => chatInitials($u, $name),
                    "senderGender" => messageGender(text($u, "gender")),
                    "typing" => ($data["typing"] ?? false) === true,
                ], $copies);
            } else {
                $ids = array_values(array_unique(profileStrings($data["messageIds"] ?? [])));
                if ($ids) {
                    $rows = $ctx->db->chatMessages->find(["chatId" => $cid, "id" => ['$in' => $ids]])->toArray();
                    mark($ctx, $u, $chat, $rows, false, copies: $copies);
                }
            }
        } elseif (in_array($action, ["", "message", "edit", "delete", "reaction", "pin", "attachments"], true)) {
            if (!$action || $action === "message") {
                if (text($data, "text") === "" && empty($data["attachments"])) return null;
                $action = "send";
            }
            $saved = writeMessage($ctx, $u, $cid, $data, $action, text($data, "messageId"), text($data, "clientId"));
            return ["message" => $saved, "messageId" => $saved["id"], "clientId" => $saved["clientId"]]
                + $this->socketFrame("ack", $cid);
        }
        return null;
    }
    public function connect(Context $ctx): void
    {
        $req = $ctx->request;
        $origin = $req->header("origin", "");
        $defaults =
            getenv("SPRING_PROFILES_ACTIVE") === "prod"
                ? "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080"
                : "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200";
        if (
            $origin &&
            !in_array($origin, preg_split("/[,; ]+/", getenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS") ?: $defaults), true)
        ) {
            reject(403);
        }
        $query = $req->queryString();
        if (preg_match('/;|%(?![0-9a-fA-F]{2})/', $query)) {
            reject(400);
        }
        $cid = "";
        foreach (explode("&", $query) as $param) {
            [$key, $value] = array_pad(explode("=", $param, 2), 2, "");
            if (rawurldecode($key) === "chatId") {
                $cid = trim(rawurldecode($value));
                break;
            }
        }
        if ($cid === "") {
            reject(400);
        }
        $profile = identify($ctx);
        [, , , $u] = requireChat($ctx->db, $profile, $cid);
        if (strtolower($req->header("upgrade", "")) !== "websocket"
                || !in_array("upgrade", array_map("trim", explode(",", strtolower($req->header("connection", "")))), true)) {
            reject(426);
        }
        $connection = $ctx->connection;
        $room = ($ctx->demo ? "true:" : "false:") . $cid;
        if (!$this->timer) {
            $redis = $ctx->server->redis;
            foreach ([STREAM, CALL_STREAM] as $stream) {
                $this->cursors[$stream] = array_key_first($redis->xRevRange($stream, "+", "-", 1) ?: []) ?? "0-0";
            }
            $this->timer = Timer::add(0.05, fn() => $this->poll($redis));
        }
        $call = new ChatCall($ctx, $u, $cid);
        $this->clients[$room][$connection->id] = [$connection, $u["userId"], $call];
        $socketId = uuid();
        $uid = $u["userId"];
        $join = function () use ($ctx, $uid, $cid, $socketId) {
            try {
                presence($ctx, $cid, "join", $uid, $socketId);
            } catch (\RedisException) {
            }
        };
        $join();
        $heartbeat = Timer::add(30, $join);
        $connection->onClose = function (TcpConnection $conn) use (
            $room,
            $call,
            $heartbeat,
            $ctx,
            $cid,
            $uid,
            $socketId,
        ) {
            Timer::del($heartbeat);
            try {
                presence($ctx, $cid, "leave", $uid, $socketId);
            } catch (\RedisException) {
            }
            try {
                $call->close();
            } catch (\RedisException) {
            }
            unset($this->clients[$room][$conn->id]);
            if (empty($this->clients[$room])) {
                unset($this->clients[$room]);
            }
            if (!$this->clients && $this->timer) {
                Timer::del($this->timer);
                $this->timer = null;
            }
        };
        $connection->onMessage = function (TcpConnection $conn, string $raw) use ($ctx, $profile, $cid, $call) {
            try {
                $data = json_decode($raw, true);
                if (!is_array($data) || !str_starts_with(ltrim($raw), "{")) {
                    reject(400);
                }
                if (strtolower(text($data, "type")) === "call") {
                    if (!$call->receive($data["call"] ?? null)) {
                        $conn->send(
                            json_encode([
                                "type" => "call",
                                "kind" => "error",
                                "chatId" => $cid,
                                "error" => message($ctx, "chat.call.error.signaling"),
                            ]),
                        );
                    }
                } else {
                    $ack = $this->receive($ctx, $profile, $cid, $data);
                    if ($ack !== null) $conn->send(json_encode($ack, JSON_THROW_ON_ERROR));
                }
            } catch (\Throwable) {
                $error = $this->socketFrame("error", $cid);
                if (is_array($data)) {
                    foreach (["messageId", "clientId"] as $field) {
                        $id = text($data, $field);
                        if ($id !== "") $error[$field] = $id;
                    }
                }
                $error["error"] = message($ctx, "chat.send.failed");
                $conn->send(json_encode($error));
            }
        };
        $connection->onBufferFull = static fn(TcpConnection $conn) => $conn->destroy();
        $connection->maxPackageSize = 65536;
        $connection->protocol = ChatWebsocket::class;
        ChatWebsocket::dealHandshake($req->rawBuffer(), $connection);
    }
}
function socket(Server $app): void
{
    $rooms = new Rooms();
    $app->route("GET", "/activities/chats/ws", $rooms->connect(...));
}
