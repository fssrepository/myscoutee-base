<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

use MongoDB\Driver\Exception\CommandException;

final class IndexDatabase extends \MongoDB\Database
{
    public $notificationOutbox, $chatMessages, $notificationRuleConfigs;
    public array $calls = [];
    public const PREVIOUS = "notification_rule_config_rule_key";

    public function __construct(private string $step)
    {
        $this->notificationOutbox = $this->chatMessages = $this->notificationRuleConfigs = $this;
    }
    public function createIndexes(array $indexes): void
    {
        if ($indexes !== [
            ["key" => ["attachments.url" => 1], "name" => "media_attachments_url", "sparse" => true],
            ["key" => ["attachments.previewUrl" => 1], "name" => "media_attachments_previewUrl", "sparse" => true],
        ]) {
            throw new \RuntimeException("Wrong media indexes");
        }
        $this->calls[] = "media";
    }
    private function record(string $action): void
    {
        $this->calls[] = $action;
        if ($this->step === $action) {
            throw new CommandException($action, 13);
        }
    }
    public function createIndex(array $key, array $options): void
    {
        if ($key === ["collapseKey" => 1, "status" => 1] && $options === ["name" => "notification_outbox_collapse_status"]) {
            $this->record("pending");
            return;
        }
        if ($key !== ["baseGroupId" => 1, "ruleKey" => 1] || $options !== ["name" => "notification_rule_group_key", "unique" => true]) {
            throw new \RuntimeException("Wrong rule index");
        }
        $this->record("create");
    }
    public function listIndexes(): iterable
    {
        $this->record("inspect");
        foreach (["notification_rule_group_key", self::PREVIOUS] as $name) {
            if ($this->step === "migrated" && $name === self::PREVIOUS) {
                return;
            }
            yield new class($name) {
                public function __construct(private string $name) {}
                public function getName(): string { return $this->name; }
            };
        }
    }
    public function dropIndex(string $name): void
    {
        if ($name !== self::PREVIOUS) {
            throw new \RuntimeException("Wrong index retired");
        }
        $this->record("drop");
        if ($this->step === "concurrent") {
            throw new CommandException("gone", 27);
        }
    }
}

foreach (["create" => 1, "inspect" => 2, "drop" => 3, "migrated" => 2, "concurrent" => 3, "ok" => 3] as $step => $count) {
    $db = new IndexDatabase($step);
    $failure = null;
    try {
        ensureRuleIndex($db);
    } catch (CommandException $error) {
        $failure = $error->getMessage();
    }
    if ($failure !== (in_array($step, ["create", "inspect", "drop"], true) ? $step : null)
        || array_shift($db->calls) !== "pending" || $db->calls !== array_slice(["create", "inspect", "drop"], 0, $count)) {
        throw new \RuntimeException("Unexpected rule migration $step");
    }
}
ensureChatMediaIndexes($db);
if (end($db->calls) !== "media") {
    throw new \RuntimeException("Missing chat indexes");
}
echo "PASS chat and notification indexes\n";
