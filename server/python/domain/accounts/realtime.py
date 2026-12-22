from base.common.bootstrap import text
from base.domain.accounts.profile import menu
from base.domain.accounts.session import body, identify, now
from starlette.responses import JSONResponse
from starlette.routing import Route


async def realtime(req):
    user = await identify(req)
    await body(req)
    uid, status = user["userId"], text(user, "profileStatus")
    counters = menu(user)
    support = ", ".join(f"{key}={value}" for key, value in counters["chat"]["supportCases"].items())
    cursor = f"{uid.replace(':', '%3A')}:{counters['chats']}:{counters['notifications']}:UserSupportCaseCountersDto[{support}]:{status}"
    devices = [
        {"deviceId": d.get("deviceId"), "notificationsEnabled": d.get("notificationsEnabled") is True}
        for d in user.get("devices") or []
    ]
    return JSONResponse(
        {
            "userId": uid,
            "cursor": cursor,
            "profileStatus": status,
            "serverTsIso": now(),
            "locationCoordinates": user.get("locationCoordinates"),
            "counters": counters,
            "notificationDevices": devices,
        }
    )


routes = [Route("/auth/me/realtime/long-poll", realtime, methods=["POST"])]
