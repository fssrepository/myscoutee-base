<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Request;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatRooms.php";

$file = tempnam(sys_get_temp_dir(), "login-");
$env = [];
foreach (["FIREBASE_ENABLED", "FIREBASE_SERVICE_ACCOUNT_PATH", "SPRING_PROFILES_ACTIVE"] as $k) {
    $env[$k] = getenv($k);
    putenv($k);
}
try {
    putenv("SPRING_PROFILES_ACTIVE=prod");
    if (!firebaseEnabled() || firebaseAccountPath() !== "/run/secrets/firebase-service-account.json")
        throw new \RuntimeException("Production Firebase defaults");
    putenv("SPRING_PROFILES_ACTIVE=dev");
    if (firebaseEnabled() || firebaseAccountPath() !== "../../secrets/firebase-service-account.json")
        throw new \RuntimeException("Development Firebase defaults");
    putenv("FIREBASE_SERVICE_ACCOUNT_PATH=$file");
    file_put_contents($file, "{}");
    $server = new Server();
    $server->real = new class extends \MongoDB\Database {
        public object $deploymentConfigurations;
        public function __construct() { $this->deploymentConfigurations = $this; }
        public function findOne(): ?array { return null; }
    };
    $request = new Request("POST /login HTTP/1.1\r\nAuthorization: Bearer fixture\r\n\r\n");
    $login = new Context($server, $request, snapshotContext([])->connection);
    foreach (["false", "TRUE"] as $value) {
        putenv("FIREBASE_ENABLED=$value");
        if (firebaseAccountPath() !== $file || firebaseEnabled() !== ($value === "TRUE"))
            throw new \RuntimeException("Firebase override ignored");
        try {
            firebaseProof($login);
            throw new \RuntimeException("Login without a project");
        } catch (Rejected $e) {
            if ($e->getCode() !== 401) throw $e;
        }
    }
} finally {
    unlink($file);
    foreach ($env as $k => $v) putenv($v === false ? $k : "$k=$v");
}

$email = "operator-0123456789abcdef01234567@deployment.invalid";
$digest = hash("sha256", "fixture");
$ctx = snapshotContext([]);
$redis = $ctx->server->redis = new class("login:bootstrap:" . hash("sha256", "$email:$digest")) extends \Redis {
    public int $now = 0, $count = 0, $until = 0;
    public string $failure = "";
    public bool $pending = false;
    public function __construct(private string $key) {}
    public function get(string $key): int
    {
        if ($key !== $this->key) throw new \RuntimeException("Wrong login key");
        if ($this->until <= $this->now) $this->count = $this->until = 0;
        return $this->count;
    }
    public function multi(int $value = \Redis::MULTI): \Redis|bool
    {
        if ($this->failure === "start") return false;
        $this->pending = true;
        return $this;
    }
    public function incr(string $key, int $by = 1): \Redis
    {
        if (!$this->pending || $key !== $this->key || $by !== 1) throw new \RuntimeException("Counter outside transaction");
        if ($this->failure === "queue") throw new \RedisException("Queue failure");
        return $this;
    }
    public function expire(string $key, int $timeout, ?string $mode = null): \Redis
    {
        if ($key !== $this->key || $timeout !== 60 || $mode !== "NX") throw new \RuntimeException("Invalid window");
        return $this;
    }
    public function discard(): bool { $this->pending = false; return true; }
    public function exec(): array|false
    {
        $this->pending = false;
        if ($this->failure === "exec") return false;
        if ($this->failure === "increment") return [false, false];
        if ($this->failure === "race") $this->count = 5;
        if (!$this->until) $this->until = $this->now + 60;
        return [++$this->count, $this->count === 1];
    }
    public function del(array|string $key, string ...$other_keys): int
    {
        if ($key !== $this->key) throw new \RuntimeException("Wrong reset key");
        $this->count = $this->until = 0;
        return 1;
    }
};
$vars = ["OPERATOR_USER" => $email, "OPERATOR_BOOTSTRAP_EMAIL" => $email,
    "OPERATOR_BOOTSTRAP_ALLOW_INSECURE" => "false", "OPERATOR_BOOTSTRAP_PASSWORD_SHA256" => $digest];
$original = [];
foreach ($vars as $k => $v) {
    $original[$k] = getenv($k);
    putenv("$k=$v");
}
try {
    $check = function (int $status, mixed $raw = "wrong", array $extra = []) use (&$ctx, $email) {
        expectRoomStatus($status, fn() => loginProof($ctx, $extra + ["email" => $email, "password" => $raw]));
    };
    $check(426);
    $ctx = new Context($ctx->server, new Request("POST /login HTTP/1.1\r\nX-Forwarded-Proto: HTTPS, http\r\n\r\n"), $ctx->connection);
    $check(404, "wrong", ["email" => "other@example.org"]);
    $check(400, str_repeat("😀", 257));
    $check(400, false);
    $check(400, "wrong", ["provider" => str_repeat("😀", 17)]);
    $check(400, "wrong", ["email" => str_repeat("😀", 128) . "@test.org"]);
    $check(401, "  ");
    if ($redis->count) throw new \RuntimeException("Counted invalid input");
    $check(401, str_repeat("😀", 256), ["provider" => str_repeat("😀", 16)]);
    $redis->now = 50;
    for ($i = 0; $i < 4; $i++) $check(401);
    $redis->now = 59;
    $check(429, "fixture");
    if ($redis->until !== 60) throw new \RuntimeException("Extended failure window");
    $redis->now = 60;
    $check(401);
    operatorPassword($ctx, $email, "fixture");
    if ($redis->count) throw new \RuntimeException("Failed to clear counter");
    foreach (["start", "queue", "exec", "increment"] as $failure) {
        $redis->failure = $failure;
        try {
            operatorPassword($ctx, $email, "wrong");
            throw new \RuntimeException("Redis failure suppressed");
        } catch (\RedisException) {}
        if ($redis->pending) throw new \RuntimeException("Transaction leaked");
    }
    $redis->failure = "race";
    $check(429);
} finally {
    foreach ($original as $k => $v) putenv($v === false ? $k : "$k=$v");
}
echo "PASS operator login window, concurrent failures, expiry and reset\n";
