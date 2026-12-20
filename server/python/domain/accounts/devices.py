from base.common.bootstrap import db, name_uuid, text
from starlette.exceptions import HTTPException
from starlette.responses import Response
from starlette.routing import Route

from .session import body, identify, now


async def devices(req):
    user = await identify(req)
    remove = req.method == "DELETE"
    data = req.query_params if remove and not await req.body() else await body(req)
    device, platform, firebase, huawei = (
        text(data, k) for k in ("deviceId", "platform", "firebaseToken", "huaweiToken")
    )
    if firebase and huawei or firebase.startswith(("ios:", "hms:")) or len(huawei) > 8188:
        raise HTTPException(400)
    if not (device or firebase or huawei):
        return Response()
    if not remove and (
        (platform == "huawei-native") != bool(huawei) or platform == "ios-native" and len(firebase) > 8188
    ):
        raise HTTPException(400)
    key, token = ("huaweiToken", huawei) if huawei else ("firebaseToken", firebase)
    ts = now()
    record = {
        "deviceId": device or name_uuid("hms:" + huawei if huawei else firebase),
        "platform": platform,
        key: token,
        "notificationsEnabled": data.get("notificationsEnabled") is not False,
        "lastRegisteredAtIso": ts,
        "lastSeenAtIso": ts,
    }
    users = db(req).users
    lookup = {"userId": user["userId"]}
    for _ in range(5):
        old = user.get("devices")
        rows = list(old or [])
        if remove:
            rows = [row for row in rows if device and row.get("deviceId") != device or token and row.get(key) != token]
            if len(rows) == len(old or []):
                return Response()
        else:
            for i, row in enumerate(rows):
                if device and row.get("deviceId") == device or token and row.get(key) == token:
                    rows[i] = record
                    break
            else:
                rows.append(record)
        if (await users.update_one({**lookup, "devices": old}, {"$set": {"devices": rows}})).matched_count:
            return Response()
        user = await users.find_one(lookup, {"devices": 1})
        if user is None:
            raise HTTPException(401)
    raise HTTPException(409)


routes = [Route("/activities/chats/devices", devices, methods=["POST", "DELETE"])]
