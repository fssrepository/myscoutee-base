from math import isfinite

from base.common.bootstrap import strings, text


def activity_count(value):
    if type(value) is int or (type(value) is float and isfinite(value)):
        return min(2147483647, max(0, int(value)))
    return 0


def counters(source, fields):
    return {k: activity_count((source or {}).get(k)) for k in fields.split()}


def menu(user):
    activities = user.get("activities") or {}
    chat = activities.get("chat") or {}
    support = counters(chat.get("supportCases"), "pending warned picked solved blocked all")
    return {
        **counters(activities, "chats notifications"),
        "chat": {**counters(chat, "all appSupport contacts"), "supportCases": support},
    }


def status_of(user):
    status = text(user, "profileStatus") or "public"
    if status not in ("blocked", "onboarding"):
        status = {
            "D": "deleted",
            "B": "blocked",
            "I": "inactive",
            "F": "friends only",
            "H": "host only",
            "A": "public",
        }.get(user.get("status"), status)
    return status


def profile(user):
    status = status_of(user)
    coords = user.get("locationCoordinates")
    counters = menu(user)
    return {
        **strings(user, "name city initials gender partitionKey previousProfileStatus deletedAtIso headline about"),
        "id": user["userId"],
        "admin": user["admin"],
        "operator": user["operator"],
        "completion": max(0, user.get("completion") or 0),
        "interfaceMode": "advanced" if user.get("interfaceMode") == "advanced" else "lite",
        "locationCoordinates": {k: coords.get(k) for k in ("latitude", "longitude")} if coords else None,
        "images": [s.strip() for s in user.get("images") or [] if s and s.strip()],
        "profileStatus": status,
        "notificationPreferences": {"muted": (user.get("notificationPreferences") or {}).get("muted") is True},
        "activities": counters,
        "counterOverrides": counters,
    }
