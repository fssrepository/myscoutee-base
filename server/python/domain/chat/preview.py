import re
from datetime import datetime, timezone

from base.common.bootstrap import text

order = [("sentAtIso", -1), ("id", -1)]

_ATTACHMENT_SUMMARIES = {
    "image": "Sent an image",
    "event": "Shared an event",
    "asset": "Shared an asset",
    "voice": "Sent a voice clip",
    "poll": "Created a poll",
    "link": "Shared a link",
}


def message_preview(latest):
    deleted = text(latest, "deletedAtIso")
    summary = "Deleted a message" if deleted else text(latest, "text")
    if not summary and latest.get("attachments"):
        first = latest["attachments"][0]
        summary = _ATTACHMENT_SUMMARIES.get(text(first, "type").lower()) or text(first, "title") or "Shared an attachment"
    return {
        "lastMessageId": text(latest, "id"),
        "lastMessage": summary,
        "lastSubjectUserId": None if deleted else text(latest, "subjectUserId") or None,
        "lastSenderId": text(latest.get("senderAvatar") or {}, "id"),
        "dateIso": latest.get("sentAtIso", ""),
    }

def chat_date(value, require_zone):
    if not isinstance(value, str):
        return None
    match = re.fullmatch(r"\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?)?)?", value)
    if not match or (require_zone and not match[2]):
        return None
    try:
        dt = datetime.fromisoformat(value)
        utc = dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
        if dt.tzinfo is None and utc.isoformat(timespec="milliseconds") == "1970-01-01T00:00:00.000+00:00":
            return None
        return utc, (match[1] or "").ljust(9, "0")
    except (ValueError, OverflowError):
        return None
