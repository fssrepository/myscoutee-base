<?php
declare(strict_types=1);
namespace MyScoutee;
function realtime(Server $app): void
{
    $app->route("POST", "/auth/me/realtime/long-poll", function (Context $ctx) {
        $u = identify($ctx);
        $ctx->body();
        $menu = menu($u);
        $counts = [];
        foreach ($menu["chat"]["supportCases"] as $key => $value) {
            $counts[] = "$key=$value";
        }
        $status = text($u, "profileStatus");
        $cursor = implode(":", [
            str_replace(":", "%3A", $u["userId"]),
            $menu["chats"],
            $menu["notifications"],
            "UserSupportCaseCountersDto[" . implode(", ", $counts) . "]",
            $status,
        ]);
        $devices = array_map(
            fn($d) => [
                "deviceId" => $d["deviceId"] ?? null,
                "notificationsEnabled" => $d["notificationsEnabled"] ?? false,
            ],
            $u["devices"] ?? [],
        );
        return [
            "userId" => $u["userId"],
            "profileStatus" => $status,
            "cursor" => $cursor,
            "counters" => $menu,
            "notificationDevices" => $devices,
            "locationCoordinates" => $u["locationCoordinates"] ?? null,
            "serverTsIso" => now(),
        ];
    });
}
