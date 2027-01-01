<?php
declare(strict_types=1);
namespace MyScoutee;

function activityCount(mixed $value): int
{
    if (!is_int($value) && (!is_float($value) || !is_finite($value))) {
        return 0;
    }
    return (int) min(2147483647, max(0, $value));
}
function counters(?array $source, string $keys): array
{
    $result = [];
    foreach (explode(" ", $keys) as $key) {
        $result[$key] = activityCount($source[$key] ?? null);
    }
    return $result;
}
function menu(array $user): array
{
    $a = $user["activities"] ?? [];
    $chat = $a["chat"] ?? [];
    return counters($a, "chats notifications") + [
        "chat" => counters($chat, "all appSupport contacts") + [
            "supportCases" => counters($chat["supportCases"] ?? [], "pending warned picked solved blocked all"),
        ],
    ];
}
function statusOf(array $user): string
{
    $status = text($user, "profileStatus") ?: "public";
    if (!in_array($status, ["blocked", "onboarding"], true)) {
        $status =
            [
                "D" => "deleted",
                "B" => "blocked",
                "I" => "inactive",
                "F" => "friends only",
                "H" => "host only",
                "A" => "public",
            ][text($user, "status")] ?? $status;
    }
    return $status;
}
function profile(array $user): array
{
    $status = statusOf($user);
    $coords = $user["locationCoordinates"] ?? null;
    $activities = menu($user);
    return strings(
        $user,
        "name city initials gender partitionKey previousProfileStatus deletedAtIso headline about",
    ) + [
        "id" => $user["userId"],
        "admin" => $user["admin"],
        "operator" => $user["operator"],
        "profileStatus" => $status,
        "completion" => max(0, $user["completion"] ?? 0),
        "interfaceMode" => text($user, "interfaceMode") === "advanced" ? "advanced" : "lite",
        "locationCoordinates" => $coords
            ? ["latitude" => $coords["latitude"], "longitude" => $coords["longitude"]]
            : null,
        "images" => array_values(array_filter(array_map("trim", $user["images"] ?? []))),
        "notificationPreferences" => ["muted" => ($user["notificationPreferences"]["muted"] ?? false) === true],
        "activities" => $activities,
        "counterOverrides" => $activities,
    ];
}
