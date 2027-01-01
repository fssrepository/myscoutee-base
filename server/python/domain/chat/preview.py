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
        "dateIso": latest["sentAtIso"],
    }
