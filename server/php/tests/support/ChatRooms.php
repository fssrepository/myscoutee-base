<?php
declare(strict_types=1);
namespace MyScoutee;

final class SnapshotRows
{
    public array $queries = [];
    public function aggregate(array $pipeline): \ArrayObject
    {
        return $this->find($pipeline);
    }
    public array $writes = [];
    public array $batches = [], $updates = [];
    public function bulkWrite(array $operations, array $options): void
    {
        $this->batches[] = $operations;
    }
    public function updateMany(array $query, array $change): void
    {
        $this->updates[] = [$query, $change];
    }
    public ?array $latest = null;
    public ?array $archive = null;
    public int $failWrite = 0;
    public int $conflict = 0;
    public function getMatchedCount(): int
    {
        return count($this->writes) === $this->conflict ? 0 : 1;
    }
    public function updateOne(array $key, array $update, array $options = []): self
    {
        $this->writes[] = [$key, $update, $options];
        if (count($this->writes) === $this->failWrite) {
            throw new \MongoDB\Driver\Exception\RuntimeException("write");
        }
        return $this;
    }
    public array $rows = [];
    public bool $failed = false;
    public bool $libraryFailure = false;
    public function findOne(array $query): ?array
    {
        $rows = $this->find($query);
        return isset($query["archivedAtIso"]) ? $this->archive : ($rows[0] ?? null);
    }
    public function find(array $query, array $options = []): \ArrayObject
    {
        $this->queries[] = $query;
        if ($this->libraryFailure) {
            throw new \MongoDB\Exception\InvalidArgumentException("read");
        }
        if ($this->failed) {
            throw new \MongoDB\Driver\Exception\RuntimeException("read");
        }
        $rows = $this->latest !== null && (isset($query["id"]) || count($this->queries) > 1) ? $this->latest : $this->rows;
        return new class($rows) extends \ArrayObject {
            public function toArray(): array { return $this->getArrayCopy(); }
        };
    }
}

function snapshotContext(array $owner, string $path = "/navigator/chat-access", ?array $payload = null, ?\MongoDB\Database $database = null,
    ?string $method = null, ?string $body = null): Context
{
    $app = new Server();
    $app->real = $app->demo = $database ?? new class extends \MongoDB\Database {
        public SnapshotRows $users, $chatAccess, $chats, $accessPolicyDefinitions, $chatMessages;
        public function __construct()
        {
            $this->users = new SnapshotRows();
            $this->chatAccess = new SnapshotRows();
            $this->chats = new SnapshotRows();
            $this->accessPolicyDefinitions = new SnapshotRows();
            $this->chatMessages = new SnapshotRows();
        }
    };
    $connection = new class extends \Workerman\Connection\TcpConnection {
        public function __construct() {}
        public function __destruct() {}
        public function getRemoteIp(): string { return "127.0.0.1"; }
    };
    $method ??= $payload === null ? "GET" : "POST";
    $body ??= $payload === null ? "" : json_encode($payload, JSON_THROW_ON_ERROR);
    $request = new \Workerman\Protocols\Http\Request(
        "$method $path HTTP/1.1\r\nHost: local\r\nContent-Length: " . strlen($body) . "\r\n\r\n" . $body
    );
    $ctx = new Context($app, $request, $connection);
    $ctx->delegated = $owner;
    return $ctx;
}

function readRoom(Context $ctx, string $path, string $method = "GET"): array|\Workerman\Protocols\Http\Response
{
    $routes = (new \ReflectionProperty(Server::class, "routes"))->getValue($ctx->server);
    if (isset($routes[$method . " " . $path])) {
        return $routes[$method . " " . $path]($ctx);
    }
    $patterns = (new \ReflectionProperty(Server::class, "patterns"))->getValue($ctx->server);
    foreach ($patterns[$method] as $pattern => $handler) {
        if (preg_match($pattern, $path, $match)) {
            return $handler($ctx, ...array_slice($match, 1));
        }
    }
    throw new \RuntimeException("Missing route $path");
}

function expectRoomStatus(int $status, callable $call): void
{
    try {
        $call();
        throw new \RuntimeException("Expected $status from room lookup");
    } catch (Rejected $error) {
        if ($error->getCode() !== $status) {
            throw $error;
        }
    }
}
