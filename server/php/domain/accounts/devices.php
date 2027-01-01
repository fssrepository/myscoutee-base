<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Response;

function deviceAddress(array $data, ?int $status = null): string
{
    $firebase = text($data, "firebaseToken");
    $huawei = text($data, "huaweiToken");
    if (
        ($firebase !== "" && $huawei !== "") || preg_match("/^(ios|hms):/", $firebase) ||
        strlen(mb_convert_encoding($huawei, "UTF-16LE", "UTF-8")) > 2 * 8188
    ) {
        if ($status !== null) {
            reject($status);
        }
        return "";
    }
    return $huawei !== "" ? "hms:" . $huawei : $firebase;
}

function updateDevice(Context $ctx): Response
{
    $user = identify($ctx);
    $remove = $ctx->request->method() === "DELETE";
    $body = $ctx->request->rawBody();
    if ($remove && $body === "") {
        $data = array_intersect_key($ctx->query, ["deviceId" => true, "firebaseToken" => true]);
    } else {
        $input = json_decode($body);
        if (!is_object($input) && ($input !== null || json_last_error() !== JSON_ERROR_NONE)) {
            reject(400);
        }
        $data = (array) $input;
    }
    foreach (["deviceId", "platform", "firebaseToken", "huaweiToken"] as $field) {
        if (isset($data[$field]) && !is_string($data[$field])) {
            reject(400);
        }
    }
    if (isset($data["notificationsEnabled"]) && !is_bool($data["notificationsEnabled"])) {
        reject(400);
    }
    $device = text($data, "deviceId");
    $platform = text($data, "platform");
    $address = deviceAddress($data, 400);
    $huawei = text($data, "huaweiToken") !== "";
    if (text($user, "userId") === "" || ($device === "" && $address === "")) {
        return new Response(200, HEADERS);
    }
    if (
        !$remove &&
        (($platform === "huawei-native") !== $huawei ||
            ($platform === "ios-native" && strlen(mb_convert_encoding($address, "UTF-16LE", "UTF-8")) > 2 * 8188))
    ) {
        reject(400);
    }
    $key = $huawei ? "huaweiToken" : "firebaseToken";
    $ts = now();
    $record = [
        "deviceId" => $device !== "" ? $device : uuid($address),
        "platform" => $platform,
        $key => text($data, $key),
        "notificationsEnabled" => ($data["notificationsEnabled"] ?? true) !== false,
        "lastRegisteredAtIso" => $ts,
        "lastSeenAtIso" => $ts,
    ];
    $users = $ctx->db->users;
    $lookup = ["userId" => $user["userId"]];
    try {
        while (true) {
            $current = $users->findOne($lookup, ["projection" => ["devices" => 1]]);
            if ($current === null) {
                break;
            }
            $old = $current["devices"] ?? null;
            $rows = is_array($old) ? $old : [];
            if ($remove) {
                $retained = [];
                foreach ($rows as $row) {
                    if (!is_array($row)) {
                        continue;
                    }
                    if (
                        ($device !== "" && text($row, "deviceId") !== $device) ||
                        (deviceAddress($row, 503) !== $address && $address !== "")
                    ) {
                        $retained[] = $row;
                    }
                }
                if (count($retained) === count($rows)) {
                    break;
                }
                $rows = $retained;
            } else {
                $index = count($rows);
                foreach ($rows as $i => $row) {
                    if (!is_array($row)) {
                        continue;
                    }
                    if (
                        ($device !== "" && text($row, "deviceId") === $device) ||
                        (deviceAddress($row, 503) === $address && $address !== "")
                    ) {
                        $index = $i;
                        break;
                    }
                }
                $rows[$index] = $record;
            }
            $match = ["_id" => $current["_id"], "devices" => $old];
            if ($users->updateOne($match, ['$set' => ["devices" => $rows]])->getMatchedCount()) {
                break;
            }
        }
    } catch (\MongoDB\Driver\Exception\Exception) {
        reject(503);
    }
    return new Response(200, HEADERS);
}
function removeRejectedDevice(\MongoDB\Database $db, string $userId, string $deviceId, string $address): void
{
    $match = ["deviceId" => $deviceId];
    if (str_starts_with($address, "hms:")) {
        $match["huaweiToken"] = substr($address, 4);
        $match["firebaseToken"] = ['$in' => [null, ""]];
    } else {
        $ios = str_starts_with($address, "ios:");
        $match["firebaseToken"] = $ios ? substr($address, 4) : $address;
        $match["huaweiToken"] = ['$in' => [null, ""]];
        $match["platform"] = $ios ? "ios-native" : ['$ne' => "ios-native"];
    }
    $db->users->updateOne(["userId" => $userId], ['$pull' => ["devices" => $match]]);
}

function devices(Server $app): void
{
    foreach (["POST", "DELETE"] as $method) {
        $app->route($method, "/activities/chats/devices", updateDevice(...));
    }
}
