<?php
declare(strict_types=1);
namespace MyScoutee;

function ensureRuleIndex(\MongoDB\Database $db): void
{
    $db->notificationOutbox->createIndex(
        ["collapseKey" => 1, "status" => 1], ["name" => "notification_outbox_collapse_status"],
    );
    $rules = $db->notificationRuleConfigs;
    $rules->createIndex(["baseGroupId" => 1, "ruleKey" => 1], ["name" => "notification_rule_group_key", "unique" => true]);
    $previous = "notification_rule_config_rule_key";
    foreach ($rules->listIndexes() as $index) {
        if ($index->getName() === $previous) {
            try {
                $rules->dropIndex($previous);
            } catch (\MongoDB\Driver\Exception\CommandException $error) {
                // Another worker may have retired the same index after the lookup.
                if ($error->getCode() !== 27) {
                    throw $error;
                }
            }
            break;
        }
    }
}
