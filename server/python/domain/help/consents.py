from base.common.bootstrap import db, is_demo, text
from base.domain.access.policy import authorize
from base.domain.accounts.session import body, identify, now
from bson import ObjectId
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.routing import Route


async def consents(req):
    actor = await identify(req)
    save = req.method == "POST"
    data = await body(req) if save else req.query_params
    uid, rid = text(data, "userId"), text(data, "revisionId")
    if not uid or not rid:
        raise HTTPException(400)
    if uid != actor["userId"]:
        raise HTTPException(403)
    if not save and data.get("revisionVersion"):
        try:
            if not -2147483648 <= int(data["revisionVersion"]) <= 2147483647:
                raise ValueError()
        except ValueError:
            raise HTTPException(400)
    database = db(req)
    if save and not is_demo(req):
        await authorize(database, "privacy.consent.submit", uid, uid, uid)
    rows = database.privacyConsents
    match = {"userId": uid, "revisionId": rid}
    row = await rows.find_one(match)
    if save:
        revision = await database.helpCenterRevisions.find_one(
            {"_id": rid, "documentType": "privacy"}, {"version": 1, "sections.id": 1, "sections.optional": 1}
        )
        if not revision:
            raise HTTPException(404)
        allowed = {s.get("id") for s in revision.get("sections") or [] if s.get("optional") is True}
        ids = data.get("approvedOptionalSectionIds") or []
        if not isinstance(ids, list) or not all(isinstance(s, str) for s in ids):
            raise HTTPException(400)
        ts = now()
        version = max(1, revision.get("version") or 0)
        row = row or {"_id": ObjectId()}
        accepted = row.get("acceptedAtIso") if (row.get("revisionVersion") or 0) >= version else None
        row = {
            **match,
            "_id": row["_id"],
            "revisionVersion": version,
            "approvedOptionalSectionIds": sorted({s.strip() for s in ids} & allowed),
            "acceptedAtIso": accepted or ts,
            "updatedAtIso": ts,
            "source": "entry" if text(data, "source") == "entry" else "settings",
        }
        await rows.replace_one({"_id": row["_id"]}, row, upsert=True)
    elif not row:
        row = await rows.find_one({"userId": uid}, sort=[("updatedAtIso", -1)])
    if not row:
        return Response()
    row["id"] = str(row.pop("_id"))
    row["revisionVersion"] = max(1, row.get("revisionVersion") or 0)
    row["source"] = "entry" if row.get("source") == "entry" else "settings"
    row["approvedOptionalSectionIds"] = sorted(set(row.get("approvedOptionalSectionIds") or []))
    return JSONResponse(row)


routes = [Route("/privacy/consents", consents, methods=["GET", "POST"])]
