<?php
declare(strict_types=1);
namespace MyScoutee;
use GuzzleHttp\Client;
use Workerman\Worker;
use Workerman\Timer;

function runtimeStatus(): void
{
    if (strtolower(getenv("MYSCOUTEE_RUNTIME_STATUS_ENABLED") ?: "false") !== "true") {
        return;
    }
    $url = getenv("MYSCOUTEE_RUNTIME_STATUS_URL") ?: "";
    $service = getenv("MYSCOUTEE_RUNTIME_STATUS_SERVICE") ?: "profilemanagement";
    $parts = parse_url($url);
    if (
        empty($parts["host"]) ||
        !in_array($parts["scheme"] ?? "", ["http", "https"], true) ||
        isset($parts["user"]) ||
        isset($parts["fragment"]) ||
        !preg_match('/^[a-zA-Z0-9_-]{1,64}$/D', $service)
    ) {
        throw new \RuntimeException("Invalid runtime-status destination");
    }
    $worker = new Worker();
    $worker->name = "MyScoutee runtime status";
    $worker->onWorkerStart = function (Worker $worker) use ($url, $service) {
        $server = new Server();
        $server->start();
        $instance = uuid();
        $client = new Client(["allow_redirects" => false, "proxy" => "", "timeout" => 1, "http_errors" => false]);
        $send = function (bool $ready) use ($url, $client, $service, $instance): bool {
            try {
                $token = trim(getenv("MYSCOUTEE_RUNTIME_STATUS_TOKEN") ?: "");
                if (!$token) {
                    $file = getenv("MYSCOUTEE_RUNTIME_STATUS_TOKEN_FILE");
                    if (!$file || !is_readable($file)) {
                        return false;
                    }
                    $token = trim(file_get_contents($file));
                }
                if (strlen($token) < 32) {
                    return false;
                }
                return $client
                    ->post($url, [
                        "headers" => ["Authorization" => "Bearer " . $token, "X-MyScoutee-Service" => $service],
                        "json" => compact("instance", "ready"),
                    ])
                    ->getStatusCode() === 204;
            } catch (\Throwable) {
                return false;
            }
        };
        $worker->onWorkerStop = fn() => $send(false);
        $available = true;
        $publish = function () use ($server, $send, &$available) {
            $accepted = $send($server->healthy());
            if ($accepted !== $available) {
                error_log("Runtime status accepted: " . ($accepted ? "true" : "false"));
            }
            $available = $accepted;
        };
        Timer::add(5, $publish);
        $publish();
    };
}
