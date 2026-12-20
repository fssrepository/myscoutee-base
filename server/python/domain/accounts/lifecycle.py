import hashlib
import hmac
import html
import json
import os
from uuid import uuid4

from base.common.bootstrap import db, is_demo, prod, text
from base.domain.access.policy import authorize
from starlette.exceptions import HTTPException
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route

from .session import body, decode, identify, now

callback = "/auth/facebook/data-deletion"


async def schedule(database, lookup, source):
    ts = now()
    fields = {
        "status": "D",
        "profileStatus": "deleted",
        "deletedAtIso": ts,
        "accountPurgePendingCounterTracked": True,
        "previousProfileStatus": {
            "$cond": [
                {"$eq": ["$profileStatus", "deleted"]},
                "$previousProfileStatus",
                {"$ifNull": ["$profileStatus", "public"]},
            ]
        },
    }
    before = await database.users.find_one_and_update(
        lookup, [{"$set": fields}], projection={"userId": 1, "accountPurgePendingCounterTracked": 1}
    )
    if not before:
        return False
    if not before.get("accountPurgePendingCounterTracked"):
        await adjust_pending(database, 1, ts)
    uid = before["userId"]
    await database.userSessionActions.insert_one(
        {
            "syncKey": str(uuid4()),
            "userId": uid,
            "action": "delete",
            "metadata": source,
            "createdDate": ts,
            "createdUser": uid,
            "updatedDate": ts,
            "updatedUser": uid,
        }
    )
    return True


async def delete(req):
    uid = (await identify(req))["userId"]
    data = await body(req) if await req.body() else {}
    if text(data, "userId") not in ("", uid):
        raise HTTPException(403)
    if not is_demo(req):
        await authorize(db(req), "user.profile.delete", uid, uid, uid)
    ok = await schedule(db(req), {"userId": uid}, "status:D")
    return JSONResponse({"submitted": ok, "message": None})


async def status(req):
    code = html.escape(req.query_params.get("code", "").strip())
    return HTMLResponse(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MyScoutee data deletion status</title><style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f6f7fb;color:#10233f;}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border:1px solid #d8e0ee;border-radius:12px;box-shadow:0 16px 40px rgba(16,35,63,.08);}h1{margin:0 0 12px;font-size:28px;line-height:1.15;}p{font-size:16px;line-height:1.6;color:#41516d;}strong{color:#10233f;}</style></head><body><main><h1>MyScoutee data deletion status</h1>'
        + (
            "<p>Confirmation code: <strong>"
            + code
            + "</strong></p><p>The deletion request has been received. If it matches an existing MyScoutee account, that account is scheduled for deletion through the same account deletion flow used in the app.</p>"
            if code
            else "<p>No confirmation code was provided. If you requested deletion through Meta/Facebook, use the status URL returned with the confirmation response.</p>"
        )
        + "<p>Deleted accounts can be reactivated within 30 days. After that window, eligible account data is permanently purged or anonymized according to the privacy policy.</p></main></body></html>"
    )


async def facebook(req):
    form = await req.form()
    if "signed_request" not in form:
        raise HTTPException(400)
    secret = os.getenv("FACEBOOK_APP_SECRET")
    if not secret:
        raise HTTPException(503)
    try:
        import base64

        sig, payload = str(form["signed_request"]).strip().split(".", 1)
        if not hmac.compare_digest(
            base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4)),
            hmac.digest(secret.encode(), payload.encode(), "sha256"),
        ):
            raise ValueError()
        data = json.loads(decode(payload))
        if (
            not isinstance(data, dict)
            or text(data, "algorithm").upper() not in ("", "HMAC-SHA256")
            or type(data.get("user_id")) not in (str, int)
        ):
            raise ValueError()
        fid = str(data["user_id"]).strip()
        if not fid:
            raise ValueError()
    except ValueError:
        raise HTTPException(400)
    await schedule(db(req), {"facebookId": fid}, "facebook-data-deletion")
    code = "FB" + hashlib.sha256(fid.encode()).hexdigest()[:24].upper()
    base = (
        os.getenv("EMAIL_BASE_URL", "https://localhost" if prod else "http://localhost").strip()
        or "https://myscoutee.com"
    )
    return JSONResponse(
        {"url": base.rstrip("/") + "/api" + callback + "/status?code=" + code, "confirmation_code": code}
    )


routes = [
    Route(callback, facebook, methods=["POST"]),
    Route(callback + "/status", status),
    Route("/auth/me/delete", delete, methods=["POST"]),
]


async def adjust_pending(database, delta, ts):
    await database.notificationRuleConfigs.update_one(
        {"ruleKey": "account-purge", "baseGroupId": None},
        [
            {
                "$set": {
                    "runState.pendingCount": {
                        "$max": [0, {"$add": [{"$ifNull": ["$runState.pendingCount", 0]}, delta]}]
                    },
                    "runState.pendingCountUnit": "admin.jobs.table.affected",
                    "runState.pendingCountUpdatedAtIso": ts,
                }
            }
        ],
    )
