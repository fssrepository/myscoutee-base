<?php
declare(strict_types=1);
namespace MyScoutee;

use MongoDB\Client;
use MongoDB\Database;
use Workerman\Protocols\Http\Request;
use Workerman\Protocols\Http\Response;
use Workerman\Worker;
use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Websocket;
use Workerman\Timer;

const HEADERS = [
    "X-Content-Type-Options" => "nosniff",
    "X-Frame-Options" => "DENY",
    "Referrer-Policy" => "strict-origin-when-cross-origin",
    "Permissions-Policy" => "geolocation=(), microphone=(), camera=()",
    "Cache-Control" => "no-cache, no-store, max-age=0, must-revalidate",
];
final class Rejected extends \RuntimeException {}
function reject(int $status): never
{
    throw new Rejected("", $status);
}
function text(?array $doc, string $key): string
{
    return is_string($doc[$key] ?? null) ? trim($doc[$key]) : "";
}
function strings(?array $doc, string $fields): array
{
    $out = [];
    foreach (explode(" ", $fields) as $key) {
        $out[$key] = text($doc, $key);
    }
    return $out;
}
function integer(mixed $raw, ?int $default): ?int
{
    if ($raw === null || $raw === "") {
        return $default;
    }
    if (!is_string($raw) || !preg_match('/^[+-]?\d+$/D', trim($raw)) || $raw > 2147483647 || $raw < -2147483648) {
        reject(400);
    }
    return (int) $raw;
}
function json(mixed $data, int $status = 200, array $headers = []): Response
{
    return new Response(
        $status,
        $headers + ["Content-Type" => "application/json"] + HEADERS,
        json_encode($data, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
    );
}
function database(string $name, string $uri): Database
{
    if (!$uri) {
        $prod = getenv("SPRING_PROFILES_ACTIVE") === "prod";
        $user = rawurlencode(getenv("MONGODB_USERNAME") ?: getenv("MONGO_APP_USERNAME") ?: "guest");
        $pass = rawurlencode(getenv("MONGODB_PASSWORD") ?: getenv("MONGO_APP_PASSWORD") ?: "guest");
        $host = getenv("MONGODB_HOST") ?: ($prod ? "mongodb" : "localhost");
        $port = getenv("MONGODB_PORT") ?: "27017";
        $uri = "mongodb://$user:$pass@$host:$port/$name";
        if ($replica = getenv("MONGODB_REPLICA_SET")) {
            $uri .= "?replicaSet=" . rawurlencode($replica);
        }
    }
    $client = new Client(
        $uri,
        ["serverSelectionTimeoutMS" => 5000],
        ["typeMap" => ["root" => "array", "document" => "array", "array" => "array"]],
    );
    return $client->selectDatabase($name);
}

final class Context
{
    public ?array $delegated = null,
        $mediaActor = null;
    public readonly bool $demo;
    public readonly Database $db;
    public readonly array $query;
    public function __construct(
        public readonly Server $server,
        public readonly Request $request,
        public readonly TcpConnection $connection,
    ) {
        $this->query = $request->get();
        $this->demo =
            strtolower(trim($request->header("x-app-session-kind", ""))) === "demo" ||
            strtolower(text($this->query, "sessionKind")) === "demo";
        $this->db =
            str_starts_with($request->path(), "/integrations/v1/") &&
            str_starts_with($request->header("authorization", ""), "Bearer mca_")
                ? realm($this)
                : ($this->demo
                    ? $server->demo
                    : $server->real);
    }
    public function body(): array
    {
        $data = json_decode($this->request->rawBody(), true);
        if (!is_array($data)) {
            reject(400);
        }
        return $data;
    }
}
require_once __DIR__ . "/mobile.php";

final class Server
{
    public ?Delegation $delegation = null;
    public ?RequestMetrics $metrics = null;
    public Database $real;
    public Database $demo;
    public \Redis $redis;
    public array $catalogs = [];
    private array $patterns = [];
    private array $routes = [];
    public function route(string $method, string $path, callable $handler): void
    {
        if (str_contains($path, "{")) {
            $pattern = preg_replace("/\{[a-zA-Z]+\}/", "([^/]+)", $path);
            $this->patterns[$method]["~^" . $pattern . '$~D'] = $handler;
            return;
        }
        $this->routes[$method . " " . $path] = $handler;
    }
    public function start(?callable $openDatabase = null, ?\Redis $redis = null): void
    {
        $prod = getenv("SPRING_PROFILES_ACTIVE") === "prod";
        $name = getenv("MONGODB_DATABASE") ?: ($prod ? "production_db" : "demo_db");
        $uri = getenv("SPRING_MONGODB_URI") ?: "";
        $demo = getenv("MONGODB_DEMO_DATABASE") ?: $name;
        $demoUri = getenv("MONGODB_DEMO_URI") ?: "";
        $openDatabase ??= database(...);
        $this->real = $openDatabase($name, $uri);
        $this->demo = $name === $demo && $uri === $demoUri ? $this->real : $openDatabase($demo, $demoUri);
        $this->redis = $redis ?? new \Redis();
        $this->redis->connect(
            getenv("SPRING_DATA_REDIS_HOST") ?: ($prod ? "redis" : "localhost"),
            (int) (getenv("SPRING_DATA_REDIS_PORT") ?: 6379),
            3,
        );
        $this->route(
            "GET",
            "/health",
            fn() => $this->healthy() ? json(["status" => "UP"]) : json(["status" => "DOWN"], 503),
        );
    }
    public function healthy(): bool
    {
        try {
            $this->real->command(["ping" => 1])->toArray();
            return (bool) $this->redis->ping();
        } catch (\Throwable) {
            return false;
        }
    }
    public function handle(TcpConnection $connection, Request $req): void
    {
        $start = $this->metrics ? hrtime(true) : 0;
        $status = 500;
        try {
            $ctx = new Context($this, $req, $connection);
            if ($response = $this->delegation?->authorize($ctx)) {
                $status = $response->getStatusCode();
                $connection->send($response);
                return;
            }
            $key = $req->method() . " " . $req->path();
            $handler = $this->routes[$key] ?? null;
            $arguments = [];
            if (!$handler) {
                foreach ($this->patterns[$req->method()] ?? [] as $pattern => $callback) {
                    if (preg_match($pattern, $req->path(), $match)) {
                        $handler = $callback;
                        $arguments = array_map("rawurldecode", array_slice($match, 1));
                        break;
                    }
                }
            }
            if (!$handler) {
                reject(404);
            }
            $response = $handler($ctx, ...$arguments);
            $status = 101;
            if ($response !== null) {
                $status = $response instanceof Response ? $response->getStatusCode() : 200;
                if (!($response instanceof Response)) {
                    $response = json($response);
                }
                $agent = $req->header("user-agent", "");
                if (str_contains($agent, "MyScouteeBuild/")) {
                    advertiseMobile($response, $agent);
                }
                $connection->send($response);
            }
        } catch (Rejected $e) {
            $status = $e->getCode();
            $connection->send(new Response($status, HEADERS));
        } catch (\Throwable $e) {
            error_log(get_class($e) . " at " . basename($e->getFile()) . " " . $e->getLine());
            $connection->send(new Response(500, HEADERS));
        } finally {
            $this->metrics?->record($status, $start);
        }
    }
}

function concurrency(): int
{
    $count = 1;
    if (preg_match("/^Cpus_allowed_list:\s+([0-9,-]+)/m", file_get_contents("/proc/self/status"), $list)) {
        $count = 0;
        foreach (explode(",", $list[1]) as $range) {
            $parts = explode("-", $range);
            $count += 1 + (int) end($parts) - (int) $parts[0];
        }
    }
    if (is_file("/sys/fs/cgroup/cpu.max")) {
        [$quota, $period] = explode(" ", trim(file_get_contents("/sys/fs/cgroup/cpu.max")));
        if ($quota !== "max") {
            $count = min($count, (int) ceil((int) $quota / (int) $period));
        }
    }
    return max(1, (int) (getenv("WEB_CONCURRENCY") ?: $count));
}

function serve(callable $register): void
{
    TcpConnection::$defaultMaxPackageSize = 11 * 1024 * 1024;
    Worker::$pidFile = "/tmp/myscoutee.pid";
    Worker::$statusFile = "/tmp/myscoutee.status";
    Worker::$logFile = "/tmp/myscoutee.log";
    $metrics = null;
    if ((getenv("MYSCOUTEE_ASSEMBLY") ?: "monolith") !== "monolith") {
        require_once __DIR__ . "/management.php";
        $metrics = management();
    } else {
        require_once __DIR__ . "/runtime.php";
        runtimeStatus();
    }
    $worker = new Worker("http://" . (getenv("SERVER_ADDRESS") ?: "0.0.0.0") . ":" . (getenv("SERVER_PORT") ?: 8080));
    $worker->name = "MyScoutee";
    $worker->count = concurrency();
    $worker->onWorkerStart = function (Worker $worker) use ($register, $metrics) {
        $server = new Server();
        $server->metrics = $metrics;
        $server->start();
        $register($server);
        $worker->onMessage = $server->handle(...);
    };
    Worker::runAll();
}
function uuid(?string $name = null): string
{
    $bytes = $name === null ? random_bytes(16) : md5($name, true);
    $bytes[6] = chr((ord($bytes[6]) & 15) | ($name === null ? 64 : 48));
    $bytes[8] = chr((ord($bytes[8]) & 63) | 128);
    return vsprintf("%s%s-%s-%s-%s-%s%s%s", str_split(bin2hex($bytes), 4));
}
