<?php
declare(strict_types=1);
namespace MyScoutee;

use DateTimeImmutable as Date;
use DateTimeZone as Zone;

function scheduledInstant(?string $value): ?float
{
    $text = trim($value ?? "");
    return chatInstant($text) === null ? null : (float) new Date($text)->format("U.u");
}

function scheduleClock(array $timing): ?array
{
    $time = trim($timing["time"] ?? "");
    if (!preg_match('/^\d\d:\d\d$/D', $time)) $time = "09:00";
    [$hours, $minutes] = array_map("intval", explode(":", $time));
    if ($hours > 23 || $minutes > 59) return null;
    $name = trim($timing["timezone"] ?? "");
    try {
        return [new Zone($name === "" ? "UTC" : $name), $hours * 3600 + $minutes * 60];
    } catch (\DateInvalidTimeZoneException) {
        return null;
    }
}

// Calendar calculations use UTC as a wall clock until resolving the final date.
function scheduledWallTime(int $wall, Zone $zone, ?int $preferred = null): int
{
    $offset = static fn(int $at): int => $zone->getOffset(new Date("@$at"));
    $before = $offset($wall - 129600);
    $after = $offset($wall + 129600);
    if ($before !== $after && $offset($wall - $after) === $after
        && ($offset($wall - $before) !== $before || $preferred === $after)) {
        return $wall - $after;
    }
    return $wall - $before;
}

function scheduleMonth(Date $day, int $months, int $wanted): int
{
    $month = $day->modify("first day of this month")->modify("$months months");
    $number = min((int) $month->format("t"), max(1, $wanted));
    return $month->setDate((int) $month->format("Y"), (int) $month->format("n"), $number)->getTimestamp();
}

function scheduledInterval(array $timing, float $last, Zone $zone): float
{
    $units = ["years" => 31536000, "months" => 2592000, "weeks" => 604800, "days" => 86400,
        "hours" => 3600, "minutes" => 60, "seconds" => 1];
    $amount = $timing["intervalAmount"] ?? 0;
    $unit = trim($timing["intervalUnit"] ?? "");
    if ($amount < 1 || !isset($units[$unit])) {
        $seconds = max(1, $timing["intervalSeconds"] ?? max(1, $timing["intervalMinutes"] ?? 60) * 60);
        foreach ($units as $unit => $size) {
            if ($seconds % $size === 0) {
                $amount = intdiv($seconds, $size);
                break;
            }
        }
    }
    if ($unit === "minutes") return (floor($last / 60) + $amount) * 60;
    if ($unit === "seconds" || $unit === "hours") return $last + $amount * $units[$unit];
    $whole = (int) floor($last);
    $offset = $zone->getOffset(new Date("@$whole"));
    $wall = $whole + $offset;
    $date = new Date("@$wall");
    $next = $unit === "weeks" || $unit === "days"
        ? $wall + $amount * $units[$unit]
        : scheduleMonth($date, $amount * ($unit === "years" ? 12 : 1), (int) $date->format("j"));
    return scheduledWallTime($next, $zone, $offset) + ($last - $whole);
}

function scheduledOccurrence(array $slot, float $now): ?int
{
    if (($slot["enabled"] ?? true) === false || !($clock = scheduleClock($slot))) return null;
    [$zone, $time] = $clock;
    $local = (int) floor($now);
    $local += $zone->getOffset(new Date("@$local"));
    $today = new Date("@$local")->setTime(0, 0);
    $at = static fn(int $day): int => scheduledWallTime($day + $time, $zone);
    $frequency = strtolower(trim($slot["frequency"] ?? ""));
    $raw = trim($slot["date"] ?? "");
    $anchor = Date::createFromFormat("!Y-m-d", $raw, new Zone("UTC"));
    if (!$anchor || $anchor->format("Y-m-d") !== $raw) $anchor = null;
    if ($frequency === "one-time") return $anchor ? $at($anchor->getTimestamp()) : null;
    if ($frequency === "weekly" || $frequency === "bi-weekly") {
        $weekday = min(7, max(1, $slot["dayOfWeek"] ?? 1));
        $onDay = static fn(Date $day): int => $day->getTimestamp() + ($weekday - (int) $day->format("N")) * 86400;
        $day = $onDay($today);
        if ($at($day) > $now) $day -= 604800;
        if ($frequency === "bi-weekly" && ($day - $onDay($anchor ?? new Date("2026-01-05 UTC"))) % 1209600 !== 0)
            $day -= 604800;
        return $at($day);
    }
    if ($frequency === "monthly" || $frequency === "yearly") {
        $yearly = $frequency === "yearly";
        $months = $yearly ? (int) ($anchor?->format("n") ?? 1) - (int) $today->format("n") : 0;
        $day = (int) ($anchor?->format("j") ?? 1);
        $current = $at(scheduleMonth($today, $months, $day));
        return $current <= $now ? $current : $at(scheduleMonth($today, $months - ($yearly ? 12 : 1), $day));
    }
    $current = $at($today->getTimestamp());
    return $current <= $now ? $current : $at($today->getTimestamp() - 86400);
}

// The jobs query already selects enabled, scheduled rules.
function scheduledDue(array $rule, float $now): bool
{
    $last = scheduledInstant($rule["runState"]["lastRunAtIso"] ?? null);
    $timing = $rule["timing"] ?? [];
    $mode = strtolower(trim($timing["mode"] ?? ""));
    $slots = array_filter($rule["scheduleSlots"] ?? [], "is_array");
    if (!$slots && !in_array($mode, ["manual", "interval", "yearly"], true)) {
        $slots[] = ["time" => $timing["time"] ?? null, "timezone" => $timing["timezone"] ?? null];
    }
    if ($slots) {
        $marker = $rule["runState"]["scheduleStartsAtIso"] ?? null;
        $start = scheduledInstant($marker);
        if ($marker !== null && $start === null) return false;
        foreach ($slots as $slot) {
            $at = scheduledOccurrence($slot, $now);
            if ($at !== null && $at <= $now && ($last === null || $last < $at) && ($start === null || $start <= $at))
                return true;
        }
        return false;
    }
    if ($mode === "manual" || !($clock = scheduleClock($timing))) return false;
    [$zone, $time] = $clock;
    $local = (int) floor($now);
    $local += $zone->getOffset(new Date("@$local"));
    $today = new Date("@$local")->setTime(0, 0);
    if ($mode === "interval") {
        return $local >= $today->getTimestamp() + $time
            && ($last === null || scheduledInterval($timing, $last, $zone) <= $now);
    }
    $month = min(12, max(1, $timing["month"] ?? 1));
    $day = scheduleMonth($today, $month - (int) $today->format("n"), $timing["dayOfMonth"] ?? 1);
    $at = scheduledWallTime($day + $time, $zone);
    return $at <= $now && ($last === null || $last < $at);
}
