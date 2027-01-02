<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

$db = new class extends \MongoDB\Database {
    public object $users, $notificationOutbox;
    public array $keys = [];
    public function __construct() { $this->users = $this->notificationOutbox = $this; }
    public function find(array $query, array $opts): array
    {
        if (!$query["operator"] || $query["status"]['$ne'] !== "D" || $opts["projection"]["workspaceGroupId"] !== 1) {
            throw new \RuntimeException("Missing role filter or workspace projection");
        }
        return [["userId" => "child", "workspaceGroupId" => "g"], [], ["userId" => "owner", "workspaceGroupId" => " "]];
    }
    public function findOne(array $query): array
    {
        $this->keys[] = $query["_id"];
        return $query;
    }
};
$previous = getenv("OPERATOR_USER");
$firebase = getenv("FIREBASE_ENABLED");
try {
    putenv("OPERATOR_USER=operator@example.org");
    $server = new Server();
    notifyRelease($server, $db, " ");
    notifyRelease($server, $db, "v2");
    if ($db->keys !== ["role:release-available:v2:owner"]) throw new \RuntimeException("Incorrect operator audience");

    $queue = new class {
        public array $items = [];
        public int $inserted = 0;
        public function findOne(): ?array { return null; }
        public function updateOne(array $q, array $update, array $opts): self
        {
            if (!$opts["upsert"]) throw new \RuntimeException("Missing insert guard");
            $this->items[] = $update['$setOnInsert'];
            $this->inserted = (int)!str_contains($q["_id"] ?? $q["syncKey"], isset($q["_id"]) ? ":lost:" : ":old:");
            return $this;
        }
        public function getUpsertedCount(): int { return $this->inserted; }
    };
    $real = new class extends \MongoDB\Database {
        public object $users, $notificationOutbox, $userNotifications, $deploymentConfigurations,
            $i18n_messages, $i18n_bundles, $mcpEventSubscriptions;
        public bool|string $active = true;
        public array $counters = [], $attention = [];
        public function __construct()
        {
            $this->users = $this->deploymentConfigurations = $this->i18n_messages =
                $this->i18n_bundles = $this->mcpEventSubscriptions = $this;
        }
        public function find(array $query, array $options): array|self
        {
            if (isset($query["lang"])) return [
                ["key" => "notification.kind.release-available.title", "value" => "New version"],
                ["key" => "notification.kind.release-available.message", "value" => "Version {releaseVersion}"],
            ];
            if (isset($query["ownerUserId"])) {
                $this->attention[] = $query["ownerUserId"];
                return $this;
            }
            return [["userId" => "owner", "locationCoordinates" => ["latitude" => 1, "longitude" => 2],
                "devices" => [["deviceId" => "phone", "firebaseToken" => "secret", "notificationsEnabled" => true]]]];
        }
        public function toArray(): array { return []; }
        public function findOne(array $query, array $opts = []): ?array
        {
            if (isset($query["lang"])) return ["version" => "v1"];
            if ($opts["projection"]["branding"] !== 1) throw new \RuntimeException("Missing branding projection");
            return $this->active ? ["firebase" => ["active" => $this->active],
                "branding" => ["productName" => " Community ", "logoUrl" => "/brand", "revision" => 4]] : null;
        }
        public function updateOne(array $q, array $update): void
        {
            if ($q !== ["userId" => "owner"]) throw new \RuntimeException("Wrong counter owner");
            $this->counters[] = $update['$inc']["activities.notifications"];
        }
    };
    $real->notificationOutbox = $queue;
    $real->userNotifications = $inbox = clone $queue;
    $server->real = $real;
    $server->demo = $demo = new ($real::class)();
    $demo->notificationOutbox = $queue;
    $demo->userNotifications = $inbox;
    foreach (["v3", "lost", "old"] as $version) notifyRelease($server, $real, $version);
    notifyRelease($server, $demo, "demo");
    $real->active = false;
    notifyRelease($server, $real, "off");
    $item = $queue->items[0];
    $payload = $item["payload"];
    if ($payload["productName"] !== "Community" || $payload["productBrandingRevision"] !== "4" ||
        $payload["icon"] !== "/brand" || $payload["badge"] !== "/brand" ||
        $payload["roleTarget"] !== "updates" || $payload["recipientScope"] !== "app-admin:operator" ||
        $item["clickUrl"] !== "/operator?notificationTarget=updates" ||
        !preg_match('/^[a-f0-9]{64}$/D', $item["firebaseDevices"]["owner"]->phone) ||
        $queue->items[3]["firebaseDeliveryRequested"] || (array)$queue->items[3]["firebaseDevices"]["owner"] ||
        isset($queue->items[4]["payload"]["icon"])) throw new \RuntimeException("Incorrect release snapshot");
    if (count($inbox->items) !== 4 || $inbox->items[0]["message"] !== "Version v3" ||
        $inbox->items[0]["outboxId"] !== "role:release-available:v3:owner" ||
        $real->counters !== [1, 1] || $demo->counters !== [1] ||
        !(demoRealm() ? $demo : $real)->attention) throw new \RuntimeException("Duplicate release counter or missing event");
    putenv("FIREBASE_ENABLED=false");
    $real->active = "false";
    notifyRelease($server, $real, "invalid");
    if (end($queue->items)["firebaseDeliveryRequested"]) throw new \RuntimeException("String flag enabled notifications");
    putenv("FIREBASE_ENABLED=TRUE");
    notifyRelease($server, $real, "startup");
    if (end($queue->items)["firebaseDevices"]["owner"]->phone !== $item["firebaseDevices"]["owner"]->phone)
        throw new \RuntimeException("Missing startup Firebase device");
} finally {
    putenv($firebase === false ? "FIREBASE_ENABLED" : "FIREBASE_ENABLED=" . $firebase);
    putenv($previous === false ? "OPERATOR_USER" : "OPERATOR_USER=" . $previous);
}
echo "PASS primary operator release audience\n";
