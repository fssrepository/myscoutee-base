<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use Workerman\Worker;
use Workerman\Timer;
function jobStamp(float $at): string
{
    return gmdate("Y-m-d\TH:i:s", (int) $at) . sprintf(".%03dZ", (int) ($at * 1000) % 1000);
}
function runScheduledJobs(Database $db, bool $demo, array $handlers): void
{
    $jobs = $db->notificationRuleConfigs;
    $where = [
        "enabled" => true,
        "baseGroupId" => null,
        "ruleKey" => ['$in' => array_keys($handlers)],
        "triggerKind" => ['$in' => ["timed", "scheduled_process"]],
    ];
    foreach (
        $jobs->find($where, ["projection" => ["ruleKey" => 1, "timing" => 1, "runState.lastRunAtIso" => 1]])
        as $rule
    ) {
        $key = $rule["ruleKey"];
        $timing = $rule["timing"] ?? [];
        $seconds = $timing["intervalSeconds"] ?? 60;
        $now = microtime(true);
        $last = $rule["runState"]["lastRunAtIso"] ?? null;
        if (
            ($timing["mode"] ?? "") !== "interval" ||
            $seconds < 1 ||
            ($last && (float) new \DateTimeImmutable($last)->format("U.u") + $seconds > $now)
        ) {
            continue;
        }
        if (
            !empty($timing["time"]) &&
            new \DateTimeImmutable("now", new \DateTimeZone($timing["timezone"] ?: "UTC"))->format("H:i") <
                $timing["time"]
        ) {
            continue;
        }
        if (
            $key === "integration-webhooks" &&
            !$db->integrationWebhookDeliveries->findOne(
                ["status" => ['$in' => ["PENDING", "RETRY", "SENDING"]]],
                ["projection" => ["_id" => 1]],
            )
        ) {
            continue;
        }
        if (
            $key === "notification-outbox" &&
            !$db->notificationOutbox->findOne(
                [
                    "baseGroupId" => null,
                    '$or' => [
                        ["status" => "pending"],
                        ["status" => "running", "lockedUntil" => ['$lte' => jobStamp($now)]],
                    ],
                ],
                ["projection" => ["_id" => 1]],
            )
        ) {
            continue;
        }
        $start = jobStamp($now);
        $match = [
            "_id" => $rule["_id"],
            "enabled" => true,
            "runState.lastRunAtIso" => $last ?: ['$in' => [null, ""]],
            '$or' => [
                ["runState.currentStatus" => ['$ne' => "running"]],
                ["runState.startedAtIso" => null],
                ["runState.startedAtIso" => ['$lte' => jobStamp($now - 7200)]],
            ],
        ];
        $fields = [
            "runState.currentStatus" => "running",
            "runState.startedAtIso" => $start,
            "runState.finishedAtIso" => "",
            "runState.durationMillis" => 0,
            "runState.progressPercent" => 0,
            "runState.progressDetail" => $key,
            "updatedDate" => $start,
            "updatedUser" => $key,
        ];
        if (!$jobs->updateOne($match, ['$set' => $fields])->getMatchedCount()) {
            continue;
        }
        $status = "completed";
        $count = 0;
        try {
            $count = $handlers[$key]($db, $demo, $now);
        } catch (\Throwable $error) {
            error_log("Job $key failed: " . $error::class);
            $status = "failed";
        }
        $end = microtime(true);
        $finish = jobStamp($end);
        $elapsed = max(0, (int) (($end - $now) * 1000));
        $detail = $key . "." . $status;
        $entry = [
            "id" => uuid(),
            "runnerUser" => $key,
            "trigger" => "scheduled",
            "startedAtIso" => $start,
            "finishedAtIso" => $finish,
            "status" => $status,
            "processedCount" => $count,
            "durationMillis" => $elapsed,
            "detail" => $detail,
        ];
        $fields = [
            "runState.currentStatus" => $status,
            "runState.progressPercent" => 100,
            "runState.progressDetail" => $detail,
            "runState.lastRunAtIso" => $finish,
            "runState.lastRunCount" => $count,
            "runState.lastRunStatus" => $status,
            "runState.lastRunDetail" => $detail,
            "runState.lastRunUser" => $key,
            "runState.durationMillis" => $elapsed,
            "runState.finishedAtIso" => $finish,
            "updatedDate" => $finish,
            "updatedUser" => $key,
        ];
        if ($status === "completed") {
            $fields["runState.pendingClaimedCount"] = 0;
        }
        $jobs->updateOne(
            ["_id" => $rule["_id"], "runState.startedAtIso" => $start, "runState.currentStatus" => "running"],
            ['$set' => $fields, '$push' => ["runHistory" => ['$each' => [$entry], '$position' => 0, '$slice' => 12]]],
        );
    }
}
function scheduleJobs(array $handlers): void
{
    if (!$handlers) {
        return;
    }
    $worker = new Worker();
    $worker->name = "MyScoutee jobs";
    $worker->onWorkerStart = function () use ($handlers) {
        $server = new Server();
        $server->start();
        $databases = $server->demo === $server->real ? [$server->real] : [$server->real, $server->demo];
        if (isset($handlers["notification-outbox"])) {
            $deliver = $handlers["notification-outbox"];
            $handlers["notification-outbox"] = static fn($db, $demo, $at) => $deliver($db, $demo, $at, $server->redis);
        }
        $other = $handlers;
        unset($other["integration-webhooks"]);
        $realm = demoRealm() ? $server->demo : $server->real;
        $nextCheck = time() + 120;
        $tick = function () use ($server, $handlers, $other, $realm, $databases, &$nextCheck) {
            if (isset($handlers["integration-webhooks"]) && time() >= $nextCheck) {
                try {
                    checkReleases($server, $databases);
                } catch (\Throwable $error) {
                    error_log("Release check failed " . $error::class);
                }
                $nextCheck = time() + 21600;
            }
            foreach ($databases as $db) {
                try {
                    runScheduledJobs($db, $db !== $server->real, $db === $realm ? $handlers : $other);
                } catch (\Throwable $error) {
                    error_log("Scheduler unavailable: " . $error::class);
                }
            }
        };
        Timer::add(isset($handlers["integration-webhooks"]) ? 1 : 10, $tick);
        $tick();
    };
}
