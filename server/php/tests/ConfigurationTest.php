<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/bootstrap.php";
require __DIR__ . "/../domain/platform/configuration.php";

function testDeploymentLandingEntry(): void
{
    $brand = ["productName" => "Sample"];
    $doc = ["interfaceModeSwitchEnabled" => false];
    $entry = ["defaultWorkspaceType" => "work", "availableWorkspaceTypes" => ["work", "dating"]];
    foreach ([
        ["", [], $brand],
        ["{", $doc, $brand + $doc],
        ["null", $doc, $brand + $doc],
        ['{"defaultWorkspaceType":"work","availableWorkspaceTypes":["dating"]}', $doc, $brand + $doc],
        ['{"defaultWorkspaceType":"work","availableWorkspaceTypes":["work",1]}', $doc, $brand + $doc],
        [json_encode($entry + ["apps" => ["private" => []], "interfaceModeSwitchEnabled" => true]), $doc, $brand + $doc + $entry],
    ] as [$header, $stored, $expected]) {
        $response = publicDeploymentResponse($brand, $stored, $header);
        if ($response->getStatusCode() !== 200 || $response->getHeader("Cache-Control") !== "no-store"
            || $response->getHeader("Vary") !== "User-Agent" || json_decode($response->rawBody(), true) !== $expected) {
            throw new \RuntimeException("Unexpected public deployment response for " . $header);
        }
    }
}

testDeploymentLandingEntry();
echo "PASS testDeploymentLandingEntry\n";

function testFirebaseNeverCachesFailuresOrDemo(): void
{
    $app = new Server();
    configuration($app);
    $collection = new class extends \MongoDB\Collection {
        public int $reads = 0;
        public function __construct(public mixed $row = null) {}
        public function findOne(array|object $filter = [], array $options = []): array|object|null
        {
            $this->reads++;
            if ($filter !== ["_id" => "deployment-configuration"]) {
                throw new \RuntimeException("Unexpected configuration filter");
            }
            if ($this->row instanceof \Throwable) {
                throw $this->row;
            }
            return $this->row;
        }
    };
    $app->real = $app->demo = new class($collection) extends \MongoDB\Database {
        public function __construct(public \MongoDB\Collection $deploymentConfigurations) {}
    };
    $connection = new class extends \Workerman\Connection\TcpConnection {
        public $response;
        public function __construct() {}
        public function __destruct() {}
        public function send(mixed $sendBuffer, bool $raw = false): ?bool
        {
            $this->response = $sendBuffer;
            return true;
        }
    };
    $doc = ["schemaVersion" => "1.6.2", "version" => 1, "branding" => ["productName" => "Sample", "homeLabel" => "Home"]];
    foreach ([
        ["demo", null, 204],
        ["inactive", $doc, 204],
        ["missing", null, 503],
        ["error", new \MongoDB\Driver\Exception\RuntimeException("read"), 503],
        ["unsupported", ["schemaVersion" => "1.6.3+build"] + $doc, 503],
        ["incomplete", ["firebase" => ["active" => true]] + $doc, 503],
    ] as [$mode, $row, $status]) {
        $collection->reads = 0;
        $collection->row = $row;
        $connection->response = null;
        $path = "/deployment/configuration/firebase-config" . ($mode === "demo" ? "?sessionKind=demo" : "");
        $app->handle($connection, new \Workerman\Protocols\Http\Request("GET $path HTTP/1.1\r\nHost: local\r\n\r\n"));
        $response = $connection->response;
        if ($response->getStatusCode() !== $status || $response->getHeader("Cache-Control") !== "no-store"
            || $response->getHeader("Pragma") !== "no-cache" || $collection->reads !== ($mode === "demo" ? 0 : 1)) {
            throw new \RuntimeException("Unexpected Firebase response in $mode");
        }
    }
}

testFirebaseNeverCachesFailuresOrDemo();
echo "PASS testFirebaseNeverCachesFailuresOrDemo\n";
