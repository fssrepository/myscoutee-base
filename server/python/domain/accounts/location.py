import os

from base.common.bootstrap import db, integer, strings, text
from base.domain.localization.bundle import message
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

gate = os.getenv("AUTH_REGION_SECURITY_ENABLED", "").lower() != "false"
fields = "name city initials gender statusText status profileStatus deletedAtIso"
projection = {
    k: 1
    for k in (fields + " age images userId operator hostTier locationCoordinates completion profileFormVersion").split()
}
projection["_id"] = 0


def point(coords):
    if coords:
        lat, lon = coords.get("latitude"), coords.get("longitude")
        if type(lat) in (float, int) and type(lon) in (float, int) and abs(lat) <= 90 and abs(lon) <= 180:
            return lon, lat
    return None


async def partitions(database, points):
    found = {}
    for start in range(0, len(points), 128):
        pipeline = []
        for i, coords in enumerate(points[start : start + 128], start):
            geo = {"type": "Point", "coordinates": coords}
            branch = [
                {"$match": {"geometry": {"$geoIntersects": {"$geometry": geo}}}},
                {"$sort": {"specificity": -1}},
                {"$limit": 1},
                {"$project": {"_id": 0, "partitionKey": 1, "index": {"$literal": i}}},
            ]
            if pipeline:
                pipeline.append({"$unionWith": {"coll": "countryPartitions", "pipeline": branch}})
            else:
                pipeline = branch
        async for row in await database.countryPartitions.aggregate(pipeline):
            found[points[row["index"]]] = text(row, "partitionKey")
    return found


async def eligibility(req):
    lat, lon = (req.query_params.get(k) for k in ("latitude", "longitude"))
    coords = key = error = None
    if lat or lon:
        try:
            coords = point({"latitude": float(lat), "longitude": float(lon)})
        except (ValueError, TypeError):
            raise HTTPException(400)
        if not coords:
            raise HTTPException(400)
        if gate:
            key = (await partitions(db(req), [coords])).get(coords) or None
            if not key:
                error = await message(req, "account.login.region.unavailable")
    return JSONResponse(
        {
            "eligible": not gate or bool(key),
            "partitionKey": key,
            "message": error,
            "securityGateEnabled": gate,
            "locationRequired": gate and not coords,
        }
    )


async def demo_users(req):
    role = req.query_params.get("role", "").strip().lower()
    member = role not in ("admin", "operator")
    limit = integer(req.query_params.get("limit"), None)
    if limit is not None:
        limit = min(500, max(1, limit))
    users, points = [], {}
    database = req.app.state.demo
    async with database.users.find(
        {"workspaceGroupId": None}, projection, collation={"locale": "en", "strength": 2}
    ).sort([("name", 1), ("userId", 1)]) as cursor:
        async for u in cursor:
            uid = text(u, "userId")
            if not uid or text(u, "profileStatus") == "onboarding":
                continue
            admin = uid.startswith("admin-demo-") or text(u, "hostTier").lower() == "admin"
            operator = u.get("operator") is True
            if not (admin if role == "admin" else operator if role == "operator" else not admin and not operator):
                continue
            image = next((v.strip() for v in u.get("images") or [] if v and v.strip()), "")
            location = u.get("locationCoordinates")
            if not (text(u, "name") or u.get("age") is not None or location or image):
                continue
            if image.endswith("/large.webp"):
                image = image[:-11] + "/small.webp"
            coords = point(location)
            if member and gate and coords:
                points[coords] = True
            users.append(
                {
                    **strings(u, fields),
                    "id": uid,
                    "avatarUrl": image,
                    "locationCoordinates": location,
                    "completion": max(0, u.get("completion") or 0),
                    "profileFormVersion": max(0, u.get("profileFormVersion") or 0),
                }
            )
            if len(users) == limit:
                break
    regions = await partitions(database, list(points))
    for user in users:
        coords = point(user["locationCoordinates"])
        user["locationRequired"] = member and (not coords or gate and not regions.get(coords))
    return JSONResponse(users)


routes = [Route("/auth/eligibility", eligibility), Route("/auth/demo-users", demo_users)]
