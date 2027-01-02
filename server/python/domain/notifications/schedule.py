import re
from calendar import monthrange
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from base.domain.chat.preview import chat_date


_UNITS = {"years": 31536000, "months": 2592000, "weeks": 604800, "days": 86400,
          "hours": 3600, "minutes": 60, "seconds": 1}


def _instant(value):
    parsed = chat_date((value or "").strip(), require_zone=True)
    return parsed[0] if parsed else None


def _clock(timing):
    zone = ZoneInfo((timing.get("timezone") or "").strip() or "UTC")
    text = (timing.get("time") or "").strip()
    return zone, time.fromisoformat(text if re.fullmatch(r"[0-9]{2}:[0-9]{2}", text) else "09:00")


def _resolve(wall, zone, preferred=None):
    # fold=0 selects the first occurrence in an overlap and moves gaps forward.
    local = wall.replace(tzinfo=zone, fold=0)
    if preferred is not None and local.utcoffset() != preferred:
        other = local.replace(fold=1)
        if other.utcoffset() == preferred and other.astimezone(UTC).astimezone(zone).fold:
            local = other
    return local.astimezone(UTC)


def _shift(day, months, wanted):
    year, month = divmod(day.year * 12 + day.month - 1 + months, 12)
    return date(year, month + 1, min(max(wanted, 1), monthrange(year, month + 1)[1]))


def _interval(timing):
    amount = timing.get("intervalAmount") or 0
    unit = (timing.get("intervalUnit") or "").strip()
    if amount > 0 and unit in _UNITS:
        return amount, unit
    seconds = timing.get("intervalSeconds")
    if seconds is None:
        minutes = timing.get("intervalMinutes")
        seconds = max(1, 60 if minutes is None else minutes) * 60
    seconds = max(1, seconds)
    return next((seconds // size, name) for name, size in _UNITS.items() if seconds % size == 0)


def _next_interval(timing, last, zone):
    amount, unit = _interval(timing)
    if unit == "minutes":
        return last.replace(second=0, microsecond=0) + timedelta(minutes=amount)
    if unit in ("hours", "seconds"):
        return last + timedelta(**{unit: amount})
    local = last.astimezone(zone)
    if unit in ("days", "weeks"):
        day = local.date() + timedelta(**{unit: amount})
    else:
        day = _shift(local, amount * (12 if unit == "years" else 1), local.day)
    return _resolve(datetime.combine(day, local.time()), zone, local.utcoffset())


def _slot(slot, now):
    if slot.get("enabled") is False:
        return None
    zone, clock = _clock(slot)
    today = now.astimezone(zone).date()
    frequency = (slot.get("frequency") or "").strip().lower()
    raw = (slot.get("date") or "").strip()
    try:
        anchor = date.fromisoformat(raw) if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw) else None
    except ValueError:
        anchor = None

    def at(day):
        return _resolve(datetime.combine(day, clock), zone)

    if frequency == "one-time":
        return at(anchor) if anchor else None
    if frequency in ("weekly", "bi-weekly"):
        weekday = min(7, max(1, slot.get("dayOfWeek") or 1))
        day = today + timedelta(days=weekday - today.isoweekday())
        if at(day) > now:
            day -= timedelta(weeks=1)
        if frequency == "bi-weekly":
            anchor = anchor or date(2026, 1, 5)
            first = anchor + timedelta(days=weekday - anchor.isoweekday())
            if (day - first).days % 14:
                day -= timedelta(weeks=1)
        return at(day)
    if frequency in ("monthly", "yearly"):
        anchor = anchor or date.min
        yearly = frequency == "yearly"
        shift = anchor.month - today.month if yearly else 0
        current = at(_shift(today, shift, anchor.day))
        return current if current <= now else at(_shift(today, shift - (12 if yearly else 1), anchor.day))
    current = at(today)
    return current if current <= now else at(today - timedelta(days=1))


def scheduled_due(rule, now):
    """The jobs query already selects enabled, scheduled rules."""
    state = rule.get("runState") or {}
    last = _instant(state.get("lastRunAtIso"))
    timing = rule.get("timing") or {}
    mode = (timing.get("mode") or "").strip().lower()
    slots = [slot for slot in rule.get("scheduleSlots") or [] if slot is not None]
    if not slots and mode not in ("manual", "interval", "yearly"):
        slots = [dict(time=timing.get("time"), timezone=timing.get("timezone"))]
    if slots:
        marker = state.get("scheduleStartsAtIso")
        start = _instant(marker)
        if marker is not None and start is None:
            return False
        for slot in slots:
            try:
                at = _slot(slot, now)
            except (KeyError, ValueError, OverflowError):
                continue
            if at and at <= now and (not last or last < at) and (not start or start <= at):
                return True
        return False
    if mode == "manual":
        return False
    try:
        zone, clock = _clock(timing)
        local = now.astimezone(zone)
        if mode == "interval":
            return local.time() >= clock and (not last or _next_interval(timing, last, zone) <= now)
        month = min(12, max(1, timing.get("month") or 1))
        day = _shift(local, month - local.month, timing.get("dayOfMonth") or 1)
        at = _resolve(datetime.combine(day, clock), zone)
        return at <= now and (not last or last < at)
    except (KeyError, ValueError, OverflowError):
        return False
