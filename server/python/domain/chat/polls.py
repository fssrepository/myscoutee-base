import json

from base.common.bootstrap import text


def _options(item, visit):
    """Preserve malformed and unchanged poll descriptions verbatim."""
    if not isinstance(item, dict) or text(item, "type").lower() != "poll":
        return item
    try:
        poll = json.loads(text(item, "description"))
    except ValueError:
        return item
    if not isinstance(poll, dict) or not isinstance(poll.get("options"), list):
        return item
    changed = False
    for option in poll["options"]:
        if not isinstance(option, dict):
            continue
        votes = option.get("votes")
        updated = visit(votes if isinstance(votes, list) else [], text(option, "id"))
        if updated is not None:
            option["votes"] = updated
            changed = True
    return dict(item, description=json.dumps(poll, separators=(",", ":"), ensure_ascii=False)) if changed else item


def _voter(vote):
    return text(vote, "userId") if isinstance(vote, dict) else ""


def voters(items, *, for_index=False):
    ids = {}

    def collect(votes, _):
        for vote in votes:
            raw = vote.get("userId") if isinstance(vote, dict) else None
            uid = str(raw) if for_index and type(raw) is int else _voter(vote)
            if uid:
                ids[uid] = None

    for item in items:
        _options(item, collect)
    return list(ids)


def map_votes(item, hidden=None, profile=None):
    def visible(votes, _):
        kept = []
        changed = False
        for vote in votes:
            uid = _voter(vote)
            if hidden and hidden(uid):
                continue
            if uid and profile and (fields := profile(uid)):
                vote.update(fields)
                changed = True
            kept.append(vote)
        return kept if changed or len(kept) != len(votes) else None

    return _options(item, visible)


def remove_votes(item, hidden):
    return map_votes(item, hidden)


def _update_vote(stored, submitted, actor):
    choice = selected = None

    def choose(votes, key):
        nonlocal choice, selected
        for vote in votes:
            if _voter(vote) == actor:
                choice, selected = key, vote

    def apply(votes, key):
        others = [v for v in votes if _voter(v) != actor]
        if choice and choice == key:
            return [*others, selected]
        return others if len(others) != len(votes) else None

    _options(submitted, choose)
    return _options(stored, apply)


def merge_votes(stored, submitted, actor):
    items = list(stored)
    matched = False
    for poll in submitted:
        if not isinstance(poll, dict) or poll.get("type") != "poll":
            continue
        for index, item in enumerate(items):
            if isinstance(item, dict) and item.get("type") == "poll" and item.get("id") == poll.get("id"):
                items[index] = _update_vote(item, poll, actor)
                matched = True
                break
    return items if matched else submitted
