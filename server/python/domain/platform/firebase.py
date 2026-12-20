import base64
import json
import re
import time
from urllib.parse import quote

import httpx
import jwt
from base.common.bootstrap import db, is_demo, text
from base.domain.accounts.session import body, now
from base.domain.localization.bundle import message
from cryptography.hazmat.primitives.asymmetric.ec import (
    SECP256R1,
    EllipticCurvePublicKey,
)
from starlette.exceptions import HTTPException

from .credentials import unseal

oauth = "https://oauth2.googleapis.com/token"
label = "operator.configuration.firebase.test."
kinds = {"FIREBASE_AUTHENTICATION": "authentication", "FIREBASE_MESSAGING": "messaging"}


class Firebase:
    def __init__(self, project, credential):
        service = json.loads(credential)
        self.project = project or text(service, "project_id")
        if (
            not re.fullmatch(r"[a-zA-Z0-9._:-]+", self.project)
            or self.project in (".", "..")
            or service.get("project_id")
            and self.project != service["project_id"]
            or service.get("type") != "service_account"
            or not text(service, "client_email")
        ):
            raise ValueError()
        self.service = service
        self.expires = 0

    async def access(self, client):
        t = int(time.time())
        if self.expires <= t:
            assertion = jwt.encode(
                dict(
                    iss=self.service["client_email"],
                    scope="https://www.googleapis.com/auth/cloud-platform",
                    aud=oauth,
                    iat=t,
                    exp=t + 3600,
                ),
                self.service["private_key"],
                algorithm="RS256",
                headers={"kid": text(self.service, "private_key_id")},
            )
            response = await client.post(
                oauth, data={"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion}
            )
            response.raise_for_status()
            payload = response.json()
            self.token = payload["access_token"]
            self.expires = t + min(3600, int(payload["expires_in"])) - 60
        return self.token

    async def call(self, client, url, data=None, origin=None):
        headers = (
            {"Origin": origin, "Referer": origin + "/"}
            if origin
            else {"Authorization": "Bearer " + await self.access(client)}
        )
        response = await client.request("POST" if data else "GET", url, headers=headers, json=data)
        response.raise_for_status()
        return response.json()

    async def send(self, client, payload):
        sent = await self.call(
            client, "https://fcm.googleapis.com/v1/projects/" + self.project + "/messages:send", {"message": payload}
        )
        if not sent["name"].startswith("projects/" + self.project + "/messages/"):
            raise ValueError()

    async def verify(self, c, kind, q, title, notice):
        if not all(text(c, k) for k in ("apiKey", "messagingSenderId", "appId", "authDomain")) or c["appId"] in (
            ".",
            "..",
        ):
            return False
        async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
            actual = await self.call(
                client,
                "https://firebase.googleapis.com/v1beta1/projects/"
                + self.project
                + "/webApps/"
                + quote(c["appId"], safe="")
                + "/config",
            )
            expected = {
                k: text(c, k) for k in ("apiKey", "messagingSenderId", "appId", "measurementId", "storageBucket")
            }
            expected.update(projectId=self.project, projectNumber=c["messagingSenderId"])
            if any(
                v and text(actual, k) != v and not (k == "storageBucket" and not text(actual, k))
                for k, v in expected.items()
            ):
                return False
            if kind == "messaging":
                key = base64.urlsafe_b64decode(c["vapidKey"] + "===")
                EllipticCurvePublicKey.from_encoded_point(SECP256R1(), key)
                for dest in dict.fromkeys([text(q, "browserReadinessToken"), text(q, "destinationToken")]):
                    if dest:
                        await self.send(
                            client,
                            dict(
                                token=dest,
                                notification=dict(title=title, body=notice),
                                data={"operator_capability_test": "true"},
                            ),
                        )
                return True
            api = "https://identitytoolkit.googleapis.com/"
            admin = api + "v2/projects/" + self.project
            config = await self.call(
                client, admin + "/config?fields=name,authorizedDomains,signIn(email(enabled,passwordRequired))"
            )
            if (
                c["authDomain"].lower().rstrip(".") not in [s.lower().rstrip(".") for s in config["authorizedDomains"]]
                or config["signIn"]["email"]["enabled"] is not True
            ):
                return False
            provider = await self.call(
                client, admin + "/defaultSupportedIdpConfigs/google.com?fields=name,enabled,clientId"
            )
            if (
                provider["enabled"] is not True
                or not provider["clientId"]
                or not provider["name"].endswith("/defaultSupportedIdpConfigs/google.com")
            ):
                return False
            origin = "https://" + c["authDomain"]
            result = await self.call(
                client,
                api + "v1/accounts:createAuthUri?key=" + quote(c["apiKey"], safe=""),
                dict(providerId="google.com", continueUri=origin + "/entry"),
                origin,
            )
            if result["providerId"] != "google.com" or not result["authUri"] or not result["sessionId"]:
                return False
            await self.call(
                client,
                api + "v1/projects/" + self.project + "/accounts:lookup",
                {"localId": ["myscoutee-operator-capability-test"]},
            )
            return True


async def change(req, doc, view):
    f = doc["firebase"]
    tested = now()

    async def save():
        result = await db(req).deploymentConfigurations.update_one(
            {"_id": doc["_id"], "version": doc["version"]},
            {"$set": {"firebase": f, "updatedAt": tested}, "$inc": {"version": 1}},
        )
        if result.matched_count != 1:
            raise HTTPException(409)
        doc["updatedAt"] = tested

    if req.url.path.endswith("/activate"):
        if is_demo(req) or not view(f)["readyToActivate"]:
            raise HTTPException(409)
        for k in kinds.values():
            unseal("firebase-" + k + "-credential", f[k + "CredentialEnvelope"])
        f.update(active=True, activatedAt=tested)
        await save()
        return None
    q = await body(req)
    k = kinds.get(text(q, "kind"))
    if not k or any(
        len(text(q, name)) > limit
        for name, limit in (("browserReadinessToken", 4096), ("destinationToken", 4096), ("browserAppId", 256))
    ):
        raise HTTPException(400)
    ok = False
    result = "demo" if is_demo(req) else k + ".unavailable"
    if not is_demo(req) and f.get("projectId") and f.get(k + "CredentialEnvelope"):
        c = f.get("publicClient") or {}
        if k == "messaging" and (
            not text(q, "browserReadinessToken")
            or not text(q, "browserAppId")
            or text(q, "browserAppId") != c.get("appId")
            or q.get("browserConfigurationRevision") != f.get("revision", 0)
        ):
            result = k + ".proof"
        else:
            try:
                service = Firebase(f["projectId"], unseal("firebase-" + k + "-credential", f[k + "CredentialEnvelope"]))
                ok = await service.verify(
                    c, k, q, doc["branding"]["productName"], await message(req, label + "messaging.success")
                )
            except (ValueError, TypeError, KeyError, AttributeError, HTTPException, jwt.PyJWTError, httpx.HTTPError):
                ok = False
            result = k + (".success" if ok else ".failed")
        f[k + "TestedRevision"] = f.get("revision", 0) if ok else None
        f[k + "TestedAt"] = tested if ok else None
        if not ok:
            f.update(active=False, activatedAt=None)
        await save()
    return dict(
        kind=q["kind"],
        success=ok,
        testedAt=tested,
        message=await message(req, label + result),
        firebase=None if is_demo(req) else view(f),
    )
