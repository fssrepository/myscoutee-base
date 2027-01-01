<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/bootstrap.php";
require_once __DIR__ . "/../domain/accounts/session.php";
require_once __DIR__ . "/../domain/localization/bundle.php";
require_once __DIR__ . "/../domain/help/documents.php";
require_once __DIR__ . "/../domain/platform/configuration.php";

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

function deploymentFixture(): array
{
    $app = new Server();
    configuration($app);
    $collection = new class {
        public array $writes = [];
        public int $matched = 1;
        public function updateOne(array $filter, array $update): object
        {
            $this->writes[] = [$filter, $update];
            if ($this->matched < 0) {
                throw new \MongoDB\Driver\Exception\RuntimeException("write failed");
            }
            return new class($this->matched) {
                public function __construct(private int $matched) {}
                public function getMatchedCount(): int { return $this->matched; }
            };
        }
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
        public $i18n_bundles, $i18n_messages, $appSettings;
        public function __construct(public object $deploymentConfigurations)
        {
            $this->appSettings = new class {
                public array $writes = [];
                public bool $missing = false;
                public function findOneAndUpdate(array $filter, array $update, array $options): ?array
                {
                    $this->writes[] = [$filter, $update, $options];
                    return $this->missing ? null : $update['$set'];
                }
            };
            $this->i18n_bundles = new class {
                public function findOne($filter) { return null; }
            };
            $this->i18n_messages = new class {
                public function find($filter, $options) { return []; }
            };
        }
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
    $doc = [
        "schemaVersion" => "1.6.2", "version" => 1,
        "branding" => ["productName" => "Sample", "homeLabel" => "Home", "logoUrl" => "", "revision" => 1],
        "privacyContact" => [], "integration" => [], "socialLinks" => [], "firebase" => ["projectId" => ""],
    ];
    return [$app, $collection, $connection, $doc];
}

function testFirebaseNeverCachesFailuresOrDemo(): void
{
    [$app, $collection, $connection, $doc] = deploymentFixture();
    foreach ([
        ["demo", null, 204],
        ["inactive", $doc, 204],
        ["missing", null, 503],
        ["error", new \MongoDB\Driver\Exception\RuntimeException("read"), 503],
        ["library", new \MongoDB\Exception\RuntimeException("cursor"), 503],
        ["unsupported", ["schemaVersion" => "1.6.3+build"] + $doc, 503],
        ["incomplete", ["firebase" => ["active" => true, "projectId" => "test"]] + $doc, 503],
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

function testPublicDeploymentValidation(): void
{
    [$app, $collection, $connection, $doc] = deploymentFixture();
    $read = static function (array $row, int $status = 503) use ($app, $collection, $connection) {
        $collection->row = $row;
        $connection->response = null;
        $app->handle($connection, new \Workerman\Protocols\Http\Request("GET /deployment/configuration HTTP/1.1\r\nHost: local\r\n\r\n"));
        if ($connection->response->getStatusCode() !== $status) {
            throw new \RuntimeException("Unexpected status for " . json_encode($row));
        }
        return json_decode($connection->response->rawBody(), true);
    };
    $link = ["provider" => "Site", "label" => "Visit", "url" => "https://site.test"];
    $email = "privacy@example.org";
    foreach (["1.6.0", "1.6.1", "1.6.2", "1.6.10", "1.10.0"] as $version) {
        $view = $read([
            "schemaVersion" => $version, "socialLinks" => [$link + ["secret" => "private"]],
            "privacyContact" => ["dataControllerName" => "Example", "privacyContactEmail" => $email],
        ] + $doc, 200);
        $expected = ["provider" => "site", "icon" => null, "handle" => null] + $link;
        if ($view["socialLinks"] != [$expected] || !$view["privacyContact"]["configured"]) {
            throw new \RuntimeException("Unexpected public fields");
        }
    }
    foreach ([null, 5, "", "1.5.2", "1.6", "1.6.01", "1.6.3-invalid", "1.6.3+build", "2.0.0"] as $version) {
        $read(["schemaVersion" => $version] + $doc);
    }
    foreach (["version", "branding", "privacyContact", "integration", "socialLinks", "firebase"] as $field) {
        $read([$field => null] + $doc);
    }
    foreach ([
        ["productName", ""], ["homeLabel", " "], ["logoUrl", null], ["revision", null],
        ["revision", -1], ["logoCharacterIndex", -2], ["logoCharacterIndex", 6],
    ] as [$key, $value]) {
        $read(["branding" => [$key => $value] + $doc["branding"]] + $doc);
    }
    $read(["firebase" => ["projectId" => null]] + $doc);
    $read(["firebase" => ["projectId" => "", "revision" => -1]] + $doc);
    foreach ([
        ["Example", ""], ["", $email], ["Example", "PRIVACY@example.org"], ["Example", "invalid"],
        ["Example ", $email], ["Example", " " . $email], ["A\nB", $email], [str_repeat("x", 161), $email],
        ["Example", str_repeat("x", 255) . "@example.org"],
    ] as [$owner, $mail]) {
        $read(["privacyContact" => ["dataControllerName" => $owner, "privacyContactEmail" => $mail]] + $doc);
    }
    $other = ["provider" => "other", "label" => "Another", "url" => "https://other.test"];
    foreach ([
        ["provider", "site"], ["provider", "bad name"], ["url", $link["url"]], ["url", "http://other.test"],
        ["provider", ".site"], ["url", "https://@other.test"],
        ["url", "https://:password@other.test"], ["url", "https://other.test\\page"],
        ["url", "https://other.test/a b"], ["url", "https://user@other.test"], ["url", "https:///a"], ["url", "%zz"], ["label", " "],
        ["icon", "embedded\nnewline"], ["handle", str_repeat("x", 81)],
    ] as [$key, $value]) {
        $read(["socialLinks" => [$link, [$key => $value] + $other]] + $doc);
    }
    if (count(configSocialLinks([$link, $link])) !== 1) {
        throw new \RuntimeException("Identical updates must be deduplicated");
    }
    try {
        configSocialLinks([$link, ["provider" => "site"] + $other]);
        throw new \RuntimeException("Conflicting provider accepted");
    } catch (Rejected $error) {
        if ($error->getCode() !== 400) {
            throw $error;
        }
    }
}

testPublicDeploymentValidation();
echo "PASS testPublicDeploymentValidation\n";

function testOperatorPermissionsAndValidationBeforeWrite(): void
{
    [$app, $collection, $connection, $doc] = deploymentFixture();
    $collection->row = $doc;
    $ctx = new Context($app, new \Workerman\Protocols\Http\Request(
        "GET /operator/configuration HTTP/1.1\r\nHost: local\r\n\r\n"
    ), $connection);
    $ctx->delegated = ["operator" => false];
    try {
        deploymentConfiguration($ctx);
        throw new \RuntimeException("Operator access required");
    } catch (Rejected $error) {
        if ($error->getCode() !== 403 || $collection->reads !== 0) {
            throw $error;
        }
    }
    $ctx->delegated = ["operator" => true];
    catalog($ctx)->setSettings(["adminEmails" => ["admin@example.org"]]);
    $view = deploymentConfiguration($ctx);
    if ($view["capability"] !== "AVAILABLE" || $view["adminEmails"] !== ["admin@example.org"]) {
        throw new \RuntimeException("Unexpected operator settings");
    }
    $body = json_encode([
        "branding" => ["productName" => "New", "logoUrl" => ""], "socialLinks" => [], "adminEmails" => [],
        "privacyContact" => ["dataControllerName" => "Example", "privacyContactEmail" => str_repeat("é", 122) . "@example.org"],
    ]);
    $ctx = new Context($app, new \Workerman\Protocols\Http\Request(
        "PUT /operator/configuration HTTP/1.1\r\nHost: local\r\nContent-Length: " . strlen($body) . "\r\n\r\n" . $body
    ), $connection);
    $ctx->delegated = ["operator" => true];
    try {
        deploymentConfiguration($ctx);
        throw new \RuntimeException("Oversize privacy contact accepted");
    } catch (Rejected $error) {
        if ($error->getCode() !== 400 || $collection->row !== $doc) {
            throw $error;
        }
    }
}

testOperatorPermissionsAndValidationBeforeWrite();
echo "PASS testOperatorPermissionsAndValidationBeforeWrite\n";

function testActiveFirebaseOnlyServesVerifiedPublicFields(): void
{
    [$app, $collection, $connection, $doc] = deploymentFixture();
    $variable = "OPERATOR_CONFIGURATION_MASTER_KEY_PATH";
    $previous = getenv($variable);
    $key = tempnam(sys_get_temp_dir(), "deployment-test-");
    try {
        file_put_contents($key, str_repeat("a", 64));
        putenv("$variable=$key");
        $client = ["apiKey" => "key", "authDomain" => "test.invalid", "messagingSenderId" => "id", "appId" => "app", "vapidKey" => "key"];
        $doc["firebase"] = [
            "active" => true, "projectId" => "test", "revision" => 1, "publicClient" => $client,
            "authenticationTestedRevision" => 0, "messagingTestedRevision" => 1,
            "authenticationCredentialEnvelope" => seal("firebase-authentication-credential", "mock-auth"),
            "messagingCredentialEnvelope" => seal("firebase-messaging-credential", "mock-messaging"),
        ];
        $read = static function (array $row, int $status) use ($app, $collection, $connection) {
            $collection->row = $row;
            $connection->response = null;
            $app->handle($connection, new \Workerman\Protocols\Http\Request(
                "GET /deployment/configuration/firebase-config HTTP/1.1\r\nHost: local\r\n\r\n"
            ));
            $response = $connection->response;
            if ($response->getStatusCode() !== $status || $response->getHeader("Cache-Control") !== "no-store") {
                throw new \RuntimeException("Unexpected Firebase response");
            }
            return json_decode($response->rawBody(), true);
        };
        $read($doc, 503);
        $doc["firebase"]["authenticationTestedRevision"] = 1;
        $expected = $client + ["projectId" => "test", "revision" => 1, "storageBucket" => "", "measurementId" => ""];
        if ($read($doc, 200) != $expected) {
            throw new \RuntimeException("Unexpected Firebase client fields");
        }
        $doc["firebase"]["messagingCredentialEnvelope"] = $doc["firebase"]["authenticationCredentialEnvelope"];
        $read($doc, 503);
    } finally {
        putenv($previous === false ? $variable : "$variable=$previous");
        unlink($key);
    }
}

testActiveFirebaseOnlyServesVerifiedPublicFields();
echo "PASS testActiveFirebaseOnlyServesVerifiedPublicFields\n";

function testDemoRejectsFirebaseCapabilityWithoutContactingProvider(): void
{
    [$app, $collection, $connection, $doc] = deploymentFixture();
    $collection->row = $doc;
    $body = json_encode(["kind" => "FIREBASE_AUTHENTICATION"]);
    $ctx = new Context($app, new \Workerman\Protocols\Http\Request(
        "POST /operator/configuration/tests?sessionKind=demo HTTP/1.1\r\nHost: local\r\nContent-Length: " . strlen($body) . "\r\n\r\n" . $body
    ), $connection);
    $ctx->delegated = ["operator" => true];
    $result = deploymentConfiguration($ctx);
    if ($result["success"] !== false || $result["firebase"] !== null || $result["kind"] !== "FIREBASE_AUTHENTICATION"
        || $collection->reads !== 1 || $collection->row !== $doc) {
        throw new \RuntimeException("Unexpected Firebase capability response in demo mode");
    }
}

testDemoRejectsFirebaseCapabilityWithoutContactingProvider();
echo "PASS testDemoRejectsFirebaseCapabilityWithoutContactingProvider\n";

function testOperatorSaveChecksVersionBeforeUpdatingSettings(): void
{
    [$app, $collection, $connection, $doc] = deploymentFixture();
    $doc["_id"] = "deployment-configuration";
    $doc["firebase"]["authenticationCredentialEnvelope"] = ["ciphertext" => "private fixture"];
    $collection->row = $doc;
    $settings = $app->real->appSettings;
    $body = json_encode([
        "adminEmails" => ["Admin@example.org", "admin@example.org"], "socialLinks" => [],
        "branding" => ["productName" => "New project", "logoUrl" => "assets/logo/heart.webp"],
        "privacyContact" => ["dataControllerName" => "Example", "privacyContactEmail" => "Privacy@example.org"],
        "integration" => ["publicBaseUrl" => "https://example.org/api/integrations/v1/"],
    ]);
    $ctx = new Context($app, new \Workerman\Protocols\Http\Request(
        "PUT /operator/configuration HTTP/1.1\r\nHost: local\r\nContent-Length: " . strlen($body) . "\r\n\r\n" . $body
    ), $connection);
    $ctx->delegated = ["operator" => true];
    foreach ([0, -1] as $matched) {
        $collection->matched = $matched;
        try {
            deploymentConfiguration($ctx);
            throw new \RuntimeException("Failed write accepted");
        } catch (Rejected $error) {
            if ($matched !== 0 || $error->getCode() !== 409) {
                throw $error;
            }
        } catch (\MongoDB\Driver\Exception\RuntimeException $error) {
            if ($matched !== -1 || $error->getMessage() !== "write failed") {
                throw $error;
            }
        }
        if ($settings->writes !== []) {
            throw new \RuntimeException("Settings were updated after a failed deployment write");
        }
    }
    $collection->matched = 1;
    $view = deploymentConfiguration($ctx);
    if ($view["branding"]["revision"] !== 2 || $view["adminEmails"] !== ["admin@example.org"]
        || $view["privacyContact"]["privacyContactEmail"] !== "privacy@example.org"
        || $view["integration"]["publicBaseUrl"] !== "https://example.org/api/integrations/v1"
        || preg_match("/ciphertext|private fixture/", json_encode($view))) {
        throw new \RuntimeException("Unexpected configuration after save");
    }
    foreach ($collection->writes as [$filter, $update]) {
        if ($filter !== ["_id" => "deployment-configuration", "version" => 1]
            || $update['$inc'] !== ["version" => 1] || array_key_exists("firebase", $update['$set'])) {
            throw new \RuntimeException("Incorrect version check or credentials overwritten");
        }
    }
    [$filter, $change, $options] = $settings->writes[0];
    if (count($settings->writes) !== 1 || $filter !== ["settingsKey" => "global"]
        || $change['$set']["adminEmails"] !== ["admin@example.org"] || !$change['$set']["adminAccessEnabled"]
        || $options["returnDocument"] !== \MongoDB\Operation\FindOneAndUpdate::RETURN_DOCUMENT_AFTER) {
        throw new \RuntimeException("Unexpected settings write");
    }
    $settings->missing = true;
    try {
        deploymentConfiguration($ctx);
        throw new \RuntimeException("Missing settings accepted");
    } catch (Rejected $error) {
        if ($error->getCode() !== 503 || catalog($ctx)->settings()["adminEmails"] !== ["admin@example.org"]) {
            throw $error;
        }
    }
}

testOperatorSaveChecksVersionBeforeUpdatingSettings();
echo "PASS testOperatorSaveChecksVersionBeforeUpdatingSettings\n";
