<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Response;

function updateDevice(Context $ctx): Response
{
    $user = identify($ctx);
    $remove = $ctx->request->method() === "DELETE";
    $data = $remove && $ctx->request->rawBody() === "" ? $ctx->query : $ctx->body();
    $device = text($data, "deviceId");
    $platform = text($data, "platform");
    $firebase = text($data, "firebaseToken");
    $huawei = text($data, "huaweiToken");
    if (($firebase && $huawei) || preg_match("/^(ios|hms):/", $firebase) || strlen($huawei) > 8188) {
        reject(400);
    }
    if (!$device && !$firebase && !$huawei) {
        return new Response(200, HEADERS);
    }
    if (
        !$remove &&
        (($platform === "huawei-native") !== !!$huawei || ($platform === "ios-native" && strlen($firebase) > 8188))
    ) {
        reject(400);
    }
    $key = $huawei ? "huaweiToken" : "firebaseToken";
    $token = $huawei ?: $firebase;
    $ts = now();
    $record = [
        "deviceId" => $device ?: uuid($huawei ? "hms:" . $huawei : $firebase),
        "platform" => $platform,
        $key => $token,
        "notificationsEnabled" => ($data["notificationsEnabled"] ?? true) !== false,
        "lastRegisteredAtIso" => $ts,
        "lastSeenAtIso" => $ts,
    ];
    $users = $ctx->db->users;
    $lookup = ["userId" => $user["userId"]];
    for ($attempt = 0; $attempt < 5; $attempt++) {
        $old = $user["devices"] ?? null;
        $rows = $old ?? [];
        if ($remove) {
            $rows = array_values(
                array_filter(
                    $rows,
                    fn($row) => ($device && text($row, "deviceId") !== $device) ||
                        ($token && text($row, $key) !== $token),
                ),
            );
            if (count($rows) === count($old ?? [])) {
                return new Response(200, HEADERS);
            }
        } else {
            $index = count($rows);
            foreach ($rows as $i => $row) {
                if (($device && text($row, "deviceId") === $device) || ($token && text($row, $key) === $token)) {
                    $index = $i;
                    break;
                }
            }
            $rows[$index] = $record;
        }
        if ($users->updateOne($lookup + ["devices" => $old], ['$set' => ["devices" => $rows]])->getMatchedCount()) {
            return new Response(200, HEADERS);
        }
        $user = $users->findOne($lookup, ["projection" => ["devices" => 1]]);
        if (!$user) {
            reject(401);
        }
    }
    reject(409);
}
function devices(Server $app): void
{
    foreach (["POST", "DELETE"] as $method) {
        $app->route($method, "/activities/chats/devices", updateDevice(...));
    }
}
