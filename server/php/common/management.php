<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Response;
use Workerman\Worker;
use Workerman\Timer;

final class RequestMetrics
{
    const LIMITS = [1, 2, 5, 10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 2000, 5000, 10000, 30000];
    private array $rows = [];
    private bool $pending = false;
    public function __construct(private string $path) {}
    public function record(int $code, int $start): void
    {
        $elapsed = hrtime(true) - $start;
        $i = 0;
        while (isset(self::LIMITS[$i]) && $elapsed > self::LIMITS[$i] * 1000000) {
            $i++;
        }
        $n = count(self::LIMITS);
        $this->rows[$code] ??= array_fill(0, $n + 2, 0);
        $this->rows[$code][$i]++;
        $this->rows[$code][$n + 1] += $elapsed;
        if (!$this->pending) {
            $this->pending = true;
            Timer::add(
                1,
                function () {
                    $path = $this->path . "/" . getmypid();
                    file_put_contents($path . ".tmp", json_encode($this->rows));
                    rename($path . ".tmp", $path);
                    $this->pending = false;
                },
                [],
                false,
            );
        }
    }
    public function read(): Response
    {
        $combined = [];
        foreach (glob($this->path . "/*") as $file) {
            $pid = basename($file);
            if (!ctype_digit($pid) || !is_dir("/proc/" . $pid)) {
                continue;
            }
            foreach (json_decode(file_get_contents($file), true) as $code => $values) {
                $combined[$code] ??= array_fill(0, count($values), 0);
                foreach ($values as $i => $v) {
                    $combined[$code][$i] += $v;
                }
            }
        }
        $body = "# TYPE http_server_requests_seconds histogram\n";
        foreach ($combined as $code => $values) {
            $label = 'status="' . $code . '"';
            $total = 0;
            foreach ([...self::LIMITS, null] as $i => $limit) {
                $total += $values[$i];
                $bound = $limit === null ? "+Inf" : $limit / 1000;
                $body .= "http_server_requests_seconds_bucket{" . $label . ',le="' . $bound . '"} ' . $total . "\n";
            }
            $body .= "http_server_requests_seconds_count{" . $label . "} " . $total . "\n";
            $body .= "http_server_requests_seconds_sum{" . $label . "} " . end($values) / 1e9 . "\n";
        }
        return new Response(200, ["Content-Type" => "text/plain; version=0.0.4; charset=utf-8"], $body);
    }
}
function management(): RequestMetrics
{
    $dir = "/tmp/metrics-" . bin2hex(random_bytes(12));
    mkdir($dir, 0700);
    $metrics = new RequestMetrics($dir);
    $worker = new Worker(
        "http://" .
            (getenv("MANAGEMENT_SERVER_ADDRESS") ?: "0.0.0.0") .
            ":" .
            (getenv("MANAGEMENT_SERVER_PORT") ?: 8081),
    );
    $worker->name = "management";
    $worker->onWorkerStart = function (Worker $worker) use ($metrics) {
        $server = new Server();
        $server->start();
        $server->route("GET", "/metrics", $metrics->read(...));
        $worker->onMessage = $server->handle(...);
    };
    Worker::$onMasterStop = function () use ($dir) {
        foreach (glob($dir . "/*") as $file) {
            unlink($file);
        }
        rmdir($dir);
    };
    return $metrics;
}
