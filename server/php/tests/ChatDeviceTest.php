<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatRooms.php";

function deviceRequest(int $expected, mixed $payload, string $method = "POST", string $query = "",
    ?\MongoDB\Database $database = null, string $user = "b"): void
{
    $path = "/activities/chats/devices";
    $body = is_string($payload) ? $payload : json_encode($payload, JSON_THROW_ON_ERROR);
    $ctx = snapshotContext(["userId" => $user], $path . $query, null, $database, $method, $body);
    devices($ctx->server);
    try {
        $status = readRoom($ctx, $path, $method)->getStatusCode();
    } catch (Rejected $error) {
        $status = $error->getCode();
    }
    if ($status !== $expected || ($database === null && $ctx->db->users->queries)) {
        throw new \RuntimeException("Expected $expected, received $status with unexpected account access or response");
    }
}

$phone = ["deviceId" => "phone", "firebaseToken" => "one"];
$other = ["deviceId" => "second", "huaweiToken" => "two"];
$limit = str_repeat("😀", 4094);
foreach ([
    "", "{} {}", [], 1, ["deviceId" => 7], ["notificationsEnabled" => "false"],
    ["firebaseToken" => "one", "huaweiToken" => "two"], ["firebaseToken" => "ios:x"], ["firebaseToken" => "hms:x"],
    ["huaweiToken" => "two"], ["platform" => "huawei-native", "firebaseToken" => "one"],
    ["platform" => "ios-native", "firebaseToken" => $limit . "x"],
    ["platform" => "huawei-native", "huaweiToken" => $limit . "x"],
] as $body) {
    deviceRequest(400, $body);
}
foreach (["null", "{}", ["deviceId" => " "]] as $body) {
    deviceRequest(200, $body);
}
deviceRequest(200, "", "DELETE", "?huaweiToken=two");
deviceRequest(200, $phone, user: "");

$db = snapshotContext([])->db;
$users = $db->users;
$users->rows = [["_id" => 42, "devices" => [$phone]]];
$current = ["_id" => 42, "devices" => [null, $other, $phone]];
$users->latest = [$current];
$users->conflict = 1;
deviceRequest(200, [
    "userId" => "other", "deviceId" => " phone ", "firebaseToken" => " two ",
    "platform" => " ios-native ", "notificationsEnabled" => false,
], database: $db);
[$match, $update] = $users->writes[1];
$ts = $update['$set']["devices"][2]["lastSeenAtIso"];
if ($users->queries !== [["userId" => "b"], ["userId" => "b"]] || $match !== $current || !$ts ||
    $update !== ['$set' => ["devices" => [null, $other, [
        "deviceId" => "phone", "platform" => "ios-native", "firebaseToken" => "two",
        "notificationsEnabled" => false, "lastRegisteredAtIso" => $ts, "lastSeenAtIso" => $ts,
    ]]]]) {
    throw new \RuntimeException("Did not retry the registration against the current list");
}
deviceRequest(200, ["platform" => "huawei-native", "huaweiToken" => " two "], database: $db);
$rows = $users->writes[2][1]['$set']["devices"];
if (count($rows) !== 3 || $rows[1]["deviceId"] !== uuid("hms:two") ||
    !$rows[1]["notificationsEnabled"] || $rows[1]["huaweiToken"] !== "two") {
    throw new \RuntimeException("Huawei identity");
}
$users->latest = [["_id" => 42]];
deviceRequest(200, ["platform" => "ios-native", "firebaseToken" => $limit], database: $db);
deviceRequest(200, ["deviceId" => "0", "huaweiToken" => "0", "platform" => "huawei-native"], database: $db);
$zero = $users->writes[4][1]['$set']["devices"][0];
if ($users->writes[3][0]["devices"] !== null || $users->writes[3][1]['$set']["devices"][0]["firebaseToken"] !== $limit ||
    $zero["deviceId"] !== "0" || $zero["huaweiToken"] !== "0") {
    throw new \RuntimeException("Token boundaries");
}

$db = snapshotContext([])->db;
$users = $db->users;
$users->rows = [["_id" => 42, "devices" => [$phone, $other]]];
$users->latest = [["_id" => 42, "devices" => [["deviceId" => "phone", "firebaseToken" => "new"]]]];
$users->conflict = 1;
$query = "?deviceId=phone&firebaseToken=one";
deviceRequest(200, "", "DELETE", $query, $db);
if (count($users->writes) !== 1 || $users->writes[0][1]['$set']["devices"] !== [$other]) {
    throw new \RuntimeException("Late opt-out removed the rotated token");
}
$users->latest = $users->rows;
deviceRequest(200, ["huaweiToken" => "two"], "DELETE", $query, $db);
$users->latest = [$current];
deviceRequest(200, ["deviceId" => "phone"], "DELETE", "", $db);
if ($users->writes[1][1]['$set']["devices"] !== [$phone] || $users->writes[2][1]['$set']["devices"] !== [$other]) {
    throw new \RuntimeException("Device opt-out body precedence");
}
$users->latest = [];
deviceRequest(200, $phone, database: $db);
$users->latest = [["_id" => 42, "devices" => [["firebaseToken" => "f", "huaweiToken" => "h"]]]];
deviceRequest(503, $phone, database: $db);
$users->latest = $users->rows;
$users->failWrite = 4;
deviceRequest(503, $phone, database: $db);
$users->failed = true;
deviceRequest(503, $phone, "DELETE", "", $db);

$db = snapshotContext([])->db;
$absent = ['$in' => [null, ""]];
foreach ([
    "ios:x" => ["firebaseToken" => "x", "huaweiToken" => $absent, "platform" => "ios-native"],
    "x" => ["firebaseToken" => "x", "huaweiToken" => $absent, "platform" => ['$ne' => "ios-native"]],
    "hms:x" => ["huaweiToken" => "x", "firebaseToken" => $absent],
] as $address => $match) {
    removeRejectedDevice($db, "b", "phone", $address);
    [$filter, $change] = array_pop($db->users->writes);
    if ($filter !== ["userId" => "b"] || $change !== ['$pull' => ["devices" => ["deviceId" => "phone"] + $match]]) {
        throw new \RuntimeException("Provider rejection lost the original delivery platform");
    }
}
$available = ["locationCoordinates" => ["latitude" => 1, "longitude" => 2], "devices" => [
    ["deviceId" => "0", "notificationsEnabled" => true, "firebaseToken" => "0", "platform" => "ios-native"],
    ["deviceId" => "second", "notificationsEnabled" => true, "huaweiToken" => "0"],
    ["deviceId" => "third", "notificationsEnabled" => true, "firebaseToken" => "0"],
]];
if (iterator_to_array(pushDevices($available)) !== ["0" => "ios:0", "second" => "hms:0", "third" => "0"]) {
    throw new \RuntimeException("Zero device or token was treated as blank");
}
