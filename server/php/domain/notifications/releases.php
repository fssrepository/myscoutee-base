<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
function notifyRelease(Server $server, Database $db, string $tag): void
{
    $emails = preg_split(
        "/[,;\s]+/",
        strtolower(getenv("OPERATOR_USER") . " " . getenv("OPERATOR_BOOTSTRAP_EMAIL")),
        -1,
        PREG_SPLIT_NO_EMPTY,
    );
    if (!$emails) {
        return;
    }
    static $fields;
    $fields ??= json_decode(
        file_get_contents(dirname(__DIR__, 3) . "/resources/platform/release-notification.json"),
        true,
        flags: JSON_THROW_ON_ERROR,
    );
    $where = ["email" => ['$in' => $emails], "operator" => true, "status" => ['$ne' => "D"]];
    foreach (
        $db->users->find($where, [
            "projection" => ["userId" => 1, "locationCoordinates" => 1, "devices" => 1, "integrationAccess" => 1],
        ])
        as $user
    ) {
        $uid = $user["userId"];
        $key = "role:release-available:" . $tag . ":" . $uid;
        if ($db->notificationOutbox->findOne(["_id" => $key], ["projection" => ["_id" => 1]])) {
            continue;
        }
        $catalog = $server->catalogs[spl_object_id($db)] ??= new Catalog($db, $db !== $server->real);
        $labels ??= $catalog->load("en")["data"];
        $title = $labels[$fields["notification_title_key"]];
        $body = str_replace("{releaseVersion}", $tag, $labels[$fields["notification_message_key"]]);
        $ts = now();
        $payload = $fields + [
            "releaseVersion" => $tag,
            "title" => $title,
            "body" => $body,
            "tag" => "release-available-" . $tag,
        ];
        $cfg = $db->deploymentConfigurations->findOne(
            ["_id" => "deployment-configuration"],
            ["projection" => ["firebase.active" => 1]],
        );
        $firebase =
            $db === $server->real && (!empty($cfg["firebase"]["active"]) || getenv("FIREBASE_ENABLED") === "true");
        $huawei =
            $db === $server->real &&
            ctype_digit((string) getenv("HUAWEI_PUSH_CLIENT_ID")) &&
            getenv("HUAWEI_PUSH_CLIENT_SECRET");
        $snapshot = [];
        foreach (pushDevices($user) as $k => $v) {
            if (str_starts_with($v, "hms:") ? $huawei : $firebase) {
                $snapshot[$k] = hash("sha256", $v);
            }
        }
        $common = [
            "title" => $title,
            "payload" => $payload,
            "createdDate" => $ts,
            "updatedDate" => $ts,
            "createdUser" => "operator",
            "updatedUser" => "operator",
        ];
        $item = $common + [
            "syncKey" => $key,
            "notificationType" => $fields["type"],
            "entityType" => "operator",
            "entityId" => $tag,
            "recipientScope" => "app-admin:operator",
            "recipientUserIds" => [$uid],
            "deliveryStrategy" => "direct",
            "firebaseDevices" => [$uid => (object) $snapshot],
            "firebaseDeliveryRequested" => $firebase || $huawei,
            "body" => $body,
            "clickUrl" => $fields["url"],
            "tag" => $payload["tag"],
            "collapseKey" => $key,
            "status" => "pending",
            "pendingCounterTracked" => true,
            "retryCount" => 0,
            "nextRetryAt" => $ts,
            "tokenSuccessCount" => 0,
            "tokenFailureCount" => 0,
        ];
        if (
            !$db->notificationOutbox
                ->updateOne(["_id" => $key], ['$setOnInsert' => $item], ["upsert" => true])
                ->getUpsertedCount()
        ) {
            continue;
        }
        $inbox = $common + [
            "outboxId" => $key,
            "recipientUserId" => $uid,
            "kind" => $fields["type"],
            "category" => "app-admin",
            "message" => $body,
            "sourceType" => "operator",
            "sourceId" => $tag,
            "actionPath" => $fields["url"],
            "revision" => 1,
            "occurrenceCount" => 1,
        ];
        if (
            $db->userNotifications
                ->updateOne(["syncKey" => $key . ":" . $uid], ['$setOnInsert' => $inbox], ["upsert" => true])
                ->getUpsertedCount()
        ) {
            $db->users->updateOne(["userId" => $uid], ['$inc' => ["activities.notifications" => 1]]);
        }
        if ($db === (demoRealm() ? $server->demo : $server->real)) {
            Events::enqueue($db, $user, $key);
        }
    }
}
