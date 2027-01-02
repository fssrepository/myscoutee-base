using System.Globalization;
namespace MyScoutee;

internal static class Schedule
{
    static readonly (string Name, int Seconds)[] Units = [
        ("years", 31536000), ("months", 2592000), ("weeks", 604800), ("days", 86400),
        ("hours", 3600), ("minutes", 60), ("seconds", 1)
    ];

    static DateTime? Instant(string text) => Chats.ChatInstant(text) is string iso
        ? DateTime.ParseExact(iso[..27], "yyyy-MM-dd'T'HH:mm:ss.fffffff", CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal)
        : null;

    static (TimeZoneInfo Zone, TimeSpan Time)? Clock(Doc timing)
    {
        var name = timing.Text("timezone");
        if (!TimeZoneInfo.TryFindSystemTimeZoneById(name == "" ? "UTC" : name, out var zone)) return null;
        var text = timing.Text("time");
        if (!System.Text.RegularExpressions.Regex.IsMatch(text, @"^[0-9]{2}:[0-9]{2}$")) text = "09:00";
        return TimeOnly.TryParseExact(text, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var clock)
            ? (zone, clock.ToTimeSpan()) : null;
    }

    // Choose the earlier offset on overlaps unless the previous offset still fits. Move gaps forward.
    static DateTime Resolve(DateTime wall, TimeZoneInfo zone, TimeSpan? preferred = null)
    {
        var utc = DateTime.SpecifyKind(wall, DateTimeKind.Utc);
        var before = zone.GetUtcOffset(utc.AddHours(-36));
        var after = zone.GetUtcOffset(utc.AddHours(36));
        return before != after && zone.GetUtcOffset(utc - after) == after &&
            (zone.GetUtcOffset(utc - before) != before || preferred is TimeSpan prior && prior == after) ? utc - after : utc - before;
    }

    static (int Amount, string Unit) Interval(Doc timing)
    {
        var amount = timing.CountOf("intervalAmount");
        var unit = timing.Text("intervalUnit");
        if (amount > 0 && Units.Any(u => u.Name == unit)) return (amount, unit);
        long seconds = timing.GetValue("intervalSeconds", BsonNull.Value).IsNumeric
            ? Math.Max(1, timing.CountOf("intervalSeconds"))
            : 60L * Math.Max(1, timing.GetValue("intervalMinutes", BsonNull.Value).IsNumeric ? timing.CountOf("intervalMinutes") : 60);
        var size = Units.First(u => seconds % u.Seconds == 0);
        return (checked((int)(seconds / size.Seconds)), size.Name);
    }

    static DateTime NextInterval(Doc timing, DateTime last, TimeZoneInfo zone)
    {
        var (amount, unit) = Interval(timing);
        if (unit == "seconds") return last.AddSeconds(amount);
        if (unit == "minutes") return last.AddTicks(-(last.Ticks % TimeSpan.TicksPerMinute)).AddMinutes(amount);
        if (unit == "hours") return last.AddHours(amount);
        var local = TimeZoneInfo.ConvertTimeFromUtc(last, zone);
        var next = unit switch
        {
            "days" => local.AddDays(amount),
            "weeks" => local.AddDays(7d * amount),
            "months" => local.AddMonths(amount),
            _ => local.AddYears(amount),
        };
        return Resolve(next, zone, zone.GetUtcOffset(last));
    }

    static DateTime SafeDate(int year, int month, int day) =>
        new(year, month, Math.Clamp(day, 1, DateTime.DaysInMonth(year, month)));

    static DateTime? Occurrence(Doc slot, DateTime now)
    {
        if (slot.GetValue("enabled", true) == BsonBoolean.False || Clock(slot) is not { } clock) return null;
        var today = TimeZoneInfo.ConvertTimeFromUtc(now, clock.Zone).Date;
        DateTime At(DateTime day) => Resolve(day + clock.Time, clock.Zone);
        var frequency = slot.Text("frequency").ToLowerInvariant();
        var dated = DateTime.TryParseExact(slot.Text("date"), "yyyy-MM-dd", CultureInfo.InvariantCulture,
            DateTimeStyles.None, out var anchor);
        if (frequency == "one-time") return dated ? At(anchor) : null;
        if (frequency is "weekly" or "bi-weekly")
        {
            var weekday = Math.Clamp(slot.CountOf("dayOfWeek"), 1, 7);
            DateTime OnDay(DateTime d) => d.AddDays(weekday - 1 - ((int)d.DayOfWeek + 6) % 7);
            var day = OnDay(today);
            if (At(day) > now) day = day.AddDays(-7);
            if (frequency == "bi-weekly" && (day - OnDay(dated ? anchor : new DateTime(2026, 1, 5))).Days % 14 != 0)
                day = day.AddDays(-7);
            return At(day);
        }
        if (frequency is "monthly" or "yearly")
        {
            bool yearly = frequency == "yearly";
            DateTime InMonth(DateTime date) => At(SafeDate(date.Year, yearly ? anchor.Month : date.Month, anchor.Day));
            var occurrence = InMonth(today);
            return occurrence <= now ? occurrence : InMonth(today.AddMonths(yearly ? -12 : -1));
        }
        var current = At(today);
        return current <= now ? current : At(today.AddDays(-1));
    }

    // The jobs query already selects enabled, scheduled rules.
    internal static bool Due(Doc rule, DateTime now)
    {
        var state = rule.Object("runState");
        var last = Instant(state.Text("lastRunAtIso"));
        bool DueAt(DateTime at) => at <= now && (last is not DateTime previous || previous < at);
        var timing = rule.Object("timing");
        var mode = timing.Text("mode").ToLowerInvariant();
        var slots = rule.List("scheduleSlots").OfType<Doc>().ToList();
        if (slots.Count == 0 && mode is not ("manual" or "interval" or "yearly"))
            slots.Add(new Doc { { "timezone", timing.Text("timezone") }, { "time", timing.Text("time") } });
        if (slots.Count > 0)
        {
            var start = Instant(state.Text("scheduleStartsAtIso"));
            if (start == null && !state.GetValue("scheduleStartsAtIso", BsonNull.Value).IsBsonNull) return false;
            return slots.Any(s => Occurrence(s, now) is DateTime at && DueAt(at) && (start is not DateTime minimum || minimum <= at));
        }
        if (mode == "manual" || Clock(timing) is not { } clock) return false;
        var local = TimeZoneInfo.ConvertTimeFromUtc(now, clock.Zone);
        if (mode == "interval")
        {
            try
            {
                return local.TimeOfDay >= clock.Time && (last == null || NextInterval(timing, last.Value, clock.Zone) <= now);
            }
            catch (ArgumentOutOfRangeException) { return false; }
        }
        var date = SafeDate(local.Year, Math.Clamp(timing.CountOf("month"), 1, 12), timing.CountOf("dayOfMonth"));
        return DueAt(Resolve(date + clock.Time, clock.Zone));
    }
}
