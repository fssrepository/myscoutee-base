from base.common.bootstrap import db, name_uuid, text
from pymongo.errors import PyMongoError
from starlette.exceptions import HTTPException
from starlette.responses import Response
from starlette.routing import Route

from .session import body, identify, now


def destination(data, status=None):
    firebase, huawei = text(data, "firebaseToken"), text(data, "huaweiToken")
    if firebase and huawei or firebase.startswith(("ios:", "hms:")) or len(huawei.encode("utf-16-le")) > 2 * 8188:
        if status:
            raise HTTPException(status)
        return ""
    return "hms:" + huawei if huawei else firebase


async def devices(req):
    user = await identify(req)
    remove = req.method == "DELETE"
    if remove and not await req.body():
        data = {k: req.query_params.get(k) for k in ("deviceId", "firebaseToken")}
    else:
        data = await body(req, allow_null=True)
    fields = ("deviceId", "platform", "firebaseToken", "huaweiToken")
    if any(data.get(k) is not None and not isinstance(data[k], str) for k in fields):
        raise HTTPException(400)
    if data.get("notificationsEnabled") is not None and not isinstance(data["notificationsEnabled"], bool):
        raise HTTPException(400)
    device, platform, firebase, huawei = (text(data, k) for k in fields)
    address = destination(data, 400)
    if not user.get("userId") or not (device or address):
        return Response()
    if not remove and (
        (platform == "huawei-native") != bool(huawei)
        or platform == "ios-native" and len(firebase.encode("utf-16-le")) > 2 * 8188
    ):
        raise HTTPException(400)
    key, token = ("huaweiToken", huawei) if huawei else ("firebaseToken", firebase)
    ts = now()
    record = {
        "deviceId": device or name_uuid(address),
        "platform": platform,
        key: token,
        "notificationsEnabled": data.get("notificationsEnabled") is not False,
        "lastRegisteredAtIso": ts,
        "lastSeenAtIso": ts,
    }
    users = db(req).users
    lookup = {"userId": user["userId"]}
    try:
        while True:
            current = await users.find_one(lookup, {"devices": 1})
            if current is None:
                return Response()
            old = current.get("devices")
            rows = list(old) if isinstance(old, list) else []
            if remove:
                retained = []
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    if device and text(row, "deviceId") != device or destination(row, 503) != address and address:
                        retained.append(row)
                if len(retained) == len(rows):
                    return Response()
                rows = retained
            else:
                for i, row in enumerate(rows):
                    if not isinstance(row, dict):
                        continue
                    if device and text(row, "deviceId") == device or destination(row, 503) == address and address:
                        rows[i] = record
                        break
                else:
                    rows.append(record)
            match = {"_id": current["_id"], "devices": old}
            if (await users.update_one(match, {"$set": {"devices": rows}})).matched_count:
                return Response()
    except PyMongoError as error:
        raise HTTPException(503) from error


async def remove_rejected_device(users, user_id, device_id, address):
    # A provider rejection is valid only for the address used during delivery.
    match = {"deviceId": device_id}
    if address.startswith("hms:"):
        match["huaweiToken"] = address[4:]
        match["firebaseToken"] = {"$in": [None, ""]}
    else:
        ios = address.startswith("ios:")
        match["firebaseToken"] = address[4:] if ios else address
        match["huaweiToken"] = {"$in": [None, ""]}
        match["platform"] = "ios-native" if ios else {"$ne": "ios-native"}
    await users.update_one({"userId": user_id}, {"$pull": {"devices": match}})


routes = [Route("/activities/chats/devices", devices, methods=["POST", "DELETE"])]
