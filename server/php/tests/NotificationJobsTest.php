<?php
declare(strict_types=1);
namespace Workerman;

final class Worker
{
    public static array $instances = [];
    public string $name;
    public $onWorkerStart;
    public function __construct() { self::$instances[] = $this; }
}

final class Timer
{
    public static array $timers = [];
    public static function add(int $interval, callable $callback): void { self::$timers[] = [$interval, $callback]; }
}

namespace MyScoutee;

function time(): int { return JobClock::$now; }
final class JobClock { public static int $now = 1000; }


require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatDatabase.php";

foreach ([
    ["UTC", "seconds", "2026-01-01T23:59:59Z", "2026-01-02T00:00:00Z"],
    ["UTC", "hours", "2026-01-01T23:05:07Z", "2026-01-02T00:05:07Z"],
    ["UTC", "weeks", "2026-01-31T08:05:00Z", "2026-02-07T08:05:00Z"],
    ["UTC", "years", "2024-02-29T08:05:00Z", "2025-02-28T08:05:00Z"],
    ["UTC", "minutes", "2026-09-02T06:49:51.458Z", "2026-09-02T06:50:00Z"],
    ["Europe/Budapest", "days", "2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z"],
    ["Europe/Budapest", "days", "2026-03-28T01:30:00Z", "2026-03-29T01:30:00Z"],
    ["Europe/Budapest", "days", "2026-10-24T00:30:00Z", "2026-10-25T00:30:00Z"],
    ["UTC", "months", "2026-01-31T02:00:00Z", "2026-02-28T02:00:00Z"],
] as [$zone, $unit, $last, $expected]) {
    $at = strtotime($expected);
    $timing = ["mode" => "interval", "time" => "00:00", "timezone" => $zone,
        "intervalAmount" => 1, "intervalUnit" => $unit, "intervalSeconds" => 13];
    $rule = ["timing" => $timing, "runState" => ["lastRunAtIso" => $last]];
    if (scheduledDue($rule, $at - 0.001) || !scheduledDue($rule, $at))
        throw new \RuntimeException("Wrong $unit boundary in $zone at $expected");
}

$overlap = ["timing" => ["mode" => "interval", "intervalAmount" => 52, "intervalUnit" => "weeks",
    "time" => "00:00", "timezone" => "Europe/Bratislava"], "runState" => ["lastRunAtIso" => "2025-10-26T01:30:00Z"]];
if (scheduledDue($overlap, strtotime("2026-10-25T00:30:00Z")) || !scheduledDue($overlap, strtotime("2026-10-25T01:30:00Z")))
    throw new \RuntimeException("Lost prior offset in autumn overlap");

$at = strtotime("2026-09-02T06:50:00Z");
$state = ["lastRunAtIso" => "2026-09-02T06:49:51Z"];
$due = static fn(array $timing) => scheduledDue(["timing" => $timing + ["mode" => "interval"], "runState" => $state], $at);
if (!$due(["time" => "06:50", "intervalSeconds" => 60]) || !$due(["time" => "00:00", "intervalMinutes" => 1])
    || !$due(["time" => "00:00", "intervalUnit" => "bad", "intervalAmount" => 1, "intervalSeconds" => 9])
    || $due(["time" => "00:00"]) || $due(["time" => "00:00", "timezone" => "Bad/Zone"])
    || $due(["time" => "25:00"]) || $due(["intervalSeconds" => 1]) || $due(["mode" => "manual"])
    || !scheduledDue(["timing" => ["mode" => "yearly", "month" => 2, "dayOfMonth" => 29]], $at)
    || $due(["mode" => "yearly"])) throw new \RuntimeException("Invalid interval, clock or annual timing");

$at = strtotime("2026-12-30T03:00:00Z");
$slot = ["frequency" => "weekly", "dayOfWeek" => 3, "time" => "03:00"];
$rule = ["scheduleSlots" => [null, ["enabled" => false], ["time" => "99:99"], $slot]];
$rule["runState"]["scheduleStartsAtIso"] = "";
if (scheduledDue($rule, $at)) throw new \RuntimeException("Unfinished import");
$rule["runState"]["scheduleStartsAtIso"] = "2026-12-29T03:00:00Z";
if (scheduledDue($rule, $at - 1) || !scheduledDue($rule, $at)) throw new \RuntimeException("Missed first slot");
$rule["runState"]["lastRunAtIso"] = "2026-12-30T03:00:00Z";
if (scheduledDue($rule, $at + 3600) || !scheduledDue($rule, $at + 604800)) throw new \RuntimeException("Wrong repeat");
$rule["runState"]["scheduleStartsAtIso"] = "2027-01-07T03:00:00Z";
if (scheduledDue($rule, $at + 9 * 86400)) throw new \RuntimeException("Backdated after reactivation");

$at = strtotime("2026-03-01T02:00:00Z");
$state = ["lastRunAtIso" => "2026-02-27T23:59:59Z"];
foreach ([
    ["one-time", "2026-02-30", false], ["one-time", "2026-02-28", true], ["one-time", "2026-03-02", false],
    ["bi-weekly", "2026-02-28", true], ["bi-weekly", "2026-02-21", false], ["yearly", "2024-02-29", true],
    ["yearly", "2025-03-02", false], ["monthly", "2026-01-31", true], ["monthly", "2026-01-01", false],
    ["daily", "", true],
] as [$freq, $date, $expected]) {
    $slot = ["frequency" => $freq, "date" => $date, "dayOfWeek" => 6, "time" => "03:00"];
    if (scheduledDue(["runState" => $state, "scheduleSlots" => [$slot]], $at) !== $expected)
        throw new \RuntimeException("Wrong $freq occurrence on $date");
}
if (!scheduledDue(["runState" => $state, "timing" => ["time" => "02:00"]], $at))
    throw new \RuntimeException("Daily fallback");

$db = new ChatDatabase([]);
$jobs = $db->notificationRuleConfigs = $db->notificationOutbox = $db->integrationWebhookDeliveries = new class {
    public array $writes = [];
    public function find(array $where, array $options): array
    {
        $fields = $options["projection"];
        if (!$where["enabled"] || !$fields["scheduleSlots"] || !$fields["runState.scheduleStartsAtIso"])
            throw new \RuntimeException("Missing schedule projection");
        $rule = ["_id" => 1, "ruleKey" => "work", "timing" => ["mode" => "interval", "time" => "00:00"]];
        return [["timing" => ["mode" => "manual"]] + $rule, ["ruleKey" => "integration-webhooks"] + $rule,
            ["ruleKey" => "notification-outbox"] + $rule, $rule,
            ["runState" => ["lastRunAtIso" => "2020-01-01T00:00:00Z"]] + $rule,
            ["runState" => ["lastRunAtIso" => "0"]] + $rule];
    }
    public function findOne(): ?array { return null; }
    public function updateOne(array $match, array $change): self
    {
        $this->writes[] = [$match, $change];
        return $this;
    }
    public function getMatchedCount(): int { return (int)(count($this->writes) > 1); }
};
$runs = 0;
$work = static function () use (&$runs): int {
    if (++$runs === 1) return 3;
    throw new \RuntimeException("private");
};
runScheduledJobs($db, true, array_fill_keys(["work", "integration-webhooks", "notification-outbox"], $work));
if ($jobs->writes[1][0]["runState.lastRunAtIso"] !== "2020-01-01T00:00:00Z")
    throw new \RuntimeException("Missing previous run guard");
if ($jobs->writes[3][0]["runState.lastRunAtIso"] !== "0")
    throw new \RuntimeException("Lost nonempty legacy guard");
if ($runs !== 2) throw new \RuntimeException("Ran unclaimed job");
foreach ([[2, "completed", 3], [4, "failed", 0]] as [$index, $status, $count]) {
    [$guard, $update] = $jobs->writes[$index];
    if ($guard["runState.startedAtIso"] !== $jobs->writes[$index - 1][1]['$set']["runState.startedAtIso"]
        || $update['$set']["runState.lastRunStatus"] !== $status || $update['$set']["runState.lastRunCount"] !== $count)
        throw new \RuntimeException("Incorrect lease or completion");
}

scheduleJobs([]);
if (\Workerman\Worker::$instances) throw new \RuntimeException("Started empty scheduler");
$redis = new class extends \Redis {
    public int $connections = 0;
    public function __construct() {}
    public function connect(string $host, int $port = 6379, float $timeout = 0, ?string $persistent_id = null,
        int $retry_interval = 0, float $read_timeout = 0, ?array $context = null): bool
    {
        if ($host === "stub" && $port === 4321 && $timeout === 3.0) $this->connections++;
        return true;
    }
};
putenv("MONGODB_DATABASE=real");
putenv("MONGODB_DEMO_DATABASE=demo");
putenv("SPRING_DATA_REDIS_HOST=stub");
putenv("SPRING_DATA_REDIS_PORT=4321");
$checks = 0;
$delivered = [];
$setup = static function (string $name): ChatDatabase {
    $db = new ChatDatabase([]);
    $db->notificationRuleConfigs = $db->notificationOutbox = new class($name) {
        public function __construct(private string $name) {}
        public function find(array $query): array
        {
            if ($this->name === "real" && JobClock::$now > 1000) throw new \RuntimeException("unavailable");
            $keys = $query["ruleKey"]['$in'];
            if (in_array("integration-webhooks", $keys, true) !== (($this->name === "demo") === demoRealm()))
                throw new \RuntimeException("Incorrect realm");
            return [["_id" => 1, "ruleKey" => "notification-outbox",
                "timing" => ["mode" => "interval", "time" => "00:00"]]];
        }
        public function findOne(): array { return ["_id" => 1]; }
        public function updateOne(): self { return $this; }
        public function getMatchedCount(): int { return 1; }
    };
    return $db;
};
$check = static function (Server $server, array $dbs) use (&$checks): void {
    if ($dbs === [$server->real, $server->demo]) $checks++;
    throw new \RuntimeException("unavailable");
};
$deliver = static function ($db, $demo, $at, $connection) use (&$delivered, $redis): int {
    if ($connection === $redis) $delivered[] = $demo;
    return 1;
};
scheduleJobs(["notification-outbox" => $deliver, "integration-webhooks" => $work], $setup, $redis, $check);
(\Workerman\Worker::$instances[0]->onWorkerStart)();
[$period, $callback] = \Workerman\Timer::$timers[0];
if ($period !== 1 || $checks !== 0 || $delivered !== [false, true]) throw new \RuntimeException("Scheduler startup");
JobClock::$now += 120;
$callback();
$callback();
if ($checks !== 1 || $delivered !== [false, true, true, true]) throw new \RuntimeException("Scheduler recovery");

putenv("MONGODB_DEMO_DATABASE=real");
$opened = 0;
scheduleJobs(["work" => $work], static function () use (&$opened): ChatDatabase {
    $opened++;
    $db = new ChatDatabase([]);
    $db->notificationRuleConfigs = new class {
        public function find(): array { return []; }
    };
    return $db;
}, $redis);
(\Workerman\Worker::$instances[1]->onWorkerStart)();
if ($opened !== 1 || $redis->connections !== 2 || \Workerman\Timer::$timers[1][0] !== 10) throw new \RuntimeException("Unexpected polling period");
