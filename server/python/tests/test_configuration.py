import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

from base.domain.platform import configuration as api
from base.domain.platform.configuration import configuration
from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request


def deployment():
    return {
        "_id": "deployment-configuration", "schemaVersion": "1.6.2", "version": 1,
        "branding": {"productName": "Sample", "homeLabel": "Home", "logoUrl": "", "revision": 1},
        "privacyContact": {}, "integration": {}, "socialLinks": [], "firebase": {"projectId": ""},
    }


class ConfigurationTests(unittest.IsolatedAsyncioTestCase):
    async def test_deployment_landing_entry(self):
        doc = deployment()
        collection = SimpleNamespace(find_one=AsyncMock(return_value=doc))
        app = SimpleNamespace(state=SimpleNamespace(real=SimpleNamespace(deploymentConfigurations=collection)))

        async def read(raw=None):
            headers = [] if raw is None else [(b"x-myscoutee-landing", raw.encode())]
            req = Request({
                "type": "http", "method": "GET", "path": "/deployment/configuration",
                "query_string": b"", "headers": headers, "app": app,
            })
            response = await configuration(req)
            collection.find_one.assert_awaited_once_with({"_id": "deployment-configuration"})
            collection.find_one.reset_mock()
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["cache-control"], "no-store")
            self.assertEqual(response.headers["vary"], "User-Agent")
            return json.loads(response.body)

        expected = await read()
        self.assertEqual(expected["productName"], "Sample")
        for key in ("interfaceModeSwitchEnabled", "defaultWorkspaceType", "availableWorkspaceTypes"):
            self.assertNotIn(key, expected)
        doc["interfaceModeSwitchEnabled"] = expected["interfaceModeSwitchEnabled"] = False
        entry = {"defaultWorkspaceType": "work", "availableWorkspaceTypes": ["work", "dating"]}
        for raw in ("{", "null", "{}"):
            self.assertEqual(await read(raw), expected)
        for types in ("work", ["dating"], ["work", 1]):
            self.assertEqual(await read(json.dumps(dict(entry, availableWorkspaceTypes=types))), expected)
        raw = json.dumps(dict(entry, apps={"private": {}}, interfaceModeSwitchEnabled=True))
        self.assertEqual(await read(raw), expected | entry)
        self.assertEqual(await read(), expected)

    async def test_firebase_never_caches_failures_or_demo(self):
        doc = deployment()
        for mode, stored, status in (
            ("demo", None, 204),
            ("inactive", doc, 204),
            ("missing", None, 503),
            ("error", OperationFailure("read"), 503),
            ("unsupported", dict(doc, schemaVersion="1.6.1+build"), 503),
            ("incomplete", dict(doc, firebase={"projectId": "test", "active": True}), 503),
            ("no brand", dict(doc, branding=None), 503),
        ):
            with self.subTest(mode=mode):
                find = AsyncMock(side_effect=stored) if isinstance(stored, Exception) else AsyncMock(return_value=stored)
                db = SimpleNamespace(deploymentConfigurations=SimpleNamespace(find_one=find))
                app = SimpleNamespace(state=SimpleNamespace(real=db, demo=db))
                req = Request({
                    "type": "http", "method": "GET", "path": "/deployment/configuration/firebase-config",
                    "query_string": b"sessionKind=demo" if mode == "demo" else b"", "headers": [], "app": app,
                })
                if status == 204:
                    result = await configuration(req)
                    self.assertEqual(result.status_code, 204)
                    self.assertEqual(result.body, b"")
                    headers = result.headers
                else:
                    with self.assertRaises(HTTPException) as error:
                        await configuration(req)
                    self.assertEqual(error.exception.status_code, 503)
                    headers = error.exception.headers
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertEqual(headers["Pragma"], "no-cache")
                self.assertEqual(find.await_count, 0 if mode == "demo" else 1)

    def request(self, path="/deployment/configuration", method="GET", operator=False):
        self.database = MagicMock()
        self.find = self.database.deploymentConfigurations.find_one = AsyncMock(return_value=deployment())
        self.catalog = SimpleNamespace(settings=AsyncMock(return_value={}), entries={})
        app = SimpleNamespace(state=SimpleNamespace(real=self.database, catalogs={self.database: self.catalog}))
        return Request({
            "type": "http", "method": method, "path": path, "query_string": b"", "headers": [],
            "app": app, "state": {"delegated": {"operator": operator}},
        })

    async def test_validates_public_configuration(self):
        req = self.request()
        doc = deployment()
        link = {"provider": "Site", "label": "Visit", "url": "https://site.test"}
        email = "privacy@example.org"

        async def reject(**fields):
            with self.subTest(fields=fields):
                self.find.return_value = doc | fields
                with self.assertRaises(HTTPException) as error:
                    await configuration(req)
                self.assertEqual(error.exception.status_code, 503)

        for schema in ("1.6.0", "1.6.1", "1.6.2", "1.6.10", "1.10.0"):
            self.find.return_value = dict(
                doc, schemaVersion=schema, socialLinks=[dict(link, secret="private")],
                privacyContact={"dataControllerName": "Example", "privacyContactEmail": email},
            )
            result = json.loads((await configuration(req)).body)
            self.assertEqual(result["socialLinks"], [dict(link, provider="site", icon=None, handle=None)])
            self.assertTrue(result["privacyContact"]["configured"])
        for schema in (None, 5, "", "1.5.2", "1.6", "1.6.01", "1.6.3-invalid", "1.6.3+build", "2.0.0"):
            await reject(schemaVersion=schema)
        for key in ("version", "branding", "privacyContact", "integration", "socialLinks", "firebase"):
            await reject(**{key: None})
        for key, value in (
            ("productName", ""), ("homeLabel", " "), ("logoUrl", None), ("revision", None),
            ("revision", -1), ("logoCharacterIndex", -2), ("logoCharacterIndex", 6),
        ):
            await reject(branding=doc["branding"] | {key: value})
        await reject(firebase={"projectId": None})
        await reject(firebase={"projectId": "", "revision": -1})
        for owner, mail in (
            ("Example", ""), ("", email), ("Example", "PRIVACY@example.org"), ("Example", "invalid"),
            ("Example ", email), ("Example", " " + email), ("A\nB", email), ("x" * 161, email),
            ("Example", "x" * 255 + "@example.org"),
        ):
            await reject(privacyContact={"dataControllerName": owner, "privacyContactEmail": mail})
        other = {"provider": "other", "label": "Another", "url": "https://other.test"}
        for key, value in (
            ("provider", "site"), ("provider", "bad name"), ("url", link["url"]), ("url", "http://other.test"),
            ("provider", ".site"), ("url", "https://@other.test"),
            ("url", "https://:password@other.test"), ("url", "https://other.test\\page"),
            ("url", "https://other.test/a b"), ("url", "https://user@other.test"), ("url", "https:///a"), ("url", "%zz"), ("label", " "),
            ("icon", "embedded\nnewline"), ("handle", "x" * 81),
        ):
            await reject(socialLinks=[link, other | {key: value}])

    async def test_active_firebase_checks_both_credentials_and_only_serves_public_fields(self):
        req = self.request("/deployment/configuration/firebase-config")
        client = {"apiKey": "key", "authDomain": "test.invalid", "messagingSenderId": "id", "appId": "app", "vapidKey": "key"}
        firebase = self.find.return_value["firebase"] = {
            "active": True, "projectId": "test", "publicClient": client, "revision": 1,
            "authenticationCredentialEnvelope": {"private": "auth"}, "messagingCredentialEnvelope": {"private": "messaging"},
            "authenticationTestedRevision": 0, "messagingTestedRevision": 1,
        }
        with patch.object(api, "unseal", return_value="private") as unseal:
            with self.assertRaises(HTTPException) as error:
                await configuration(req)
            self.assertEqual(error.exception.status_code, 503)
            unseal.assert_not_called()
            firebase["authenticationTestedRevision"] = 1
            response = await configuration(req)
            self.assertEqual(response.headers["cache-control"], "no-store")
            self.assertEqual(json.loads(response.body), dict(client, projectId="test", revision=1, storageBucket="", measurementId=""))
            self.assertEqual(unseal.call_args_list, [
                call("firebase-authentication-credential", {"private": "auth"}),
                call("firebase-messaging-credential", {"private": "messaging"}),
            ])

    async def test_operator_permission_test_and_activation(self):
        req = self.request("/operator/configuration")
        with self.assertRaises(HTTPException) as error:
            await configuration(req)
        self.assertEqual(error.exception.status_code, 403)
        self.find.assert_not_called()
        req.state.delegated["operator"] = True
        self.assertEqual(json.loads((await configuration(req)).body)["adminEmails"], [])
        with patch.object(api, "change", side_effect=[{"success": True}, None]) as change:
            test = self.request("/operator/configuration/tests", "POST", True)
            self.assertEqual(json.loads((await configuration(test)).body), {"success": True})
            activate = self.request("/operator/configuration/firebase/activate", "POST", True)
            self.assertEqual(json.loads((await configuration(activate)).body)["capability"], "AVAILABLE")
            self.assertEqual(change.await_count, 2)

    async def test_operator_save_normalizes_links_and_rejects_duplicate_providers_before_write(self):
        req = self.request("/operator/configuration", "PUT", True)
        update = self.database.deploymentConfigurations.update_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))
        self.database.appSettings.find_one_and_update = AsyncMock(return_value={"adminEmails": ["admin@example.org"]})
        self.catalog.settings.side_effect = lambda: self.catalog.entries["settings"]
        link = {"provider": "Site", "label": "Visit", "url": "https://site.test"}
        payload = {
            "adminEmails": ["ADMIN@example.org"], "branding": {"productName": "New", "logoUrl": ""},
            "socialLinks": [link, link],
        }
        with patch.object(api, "body", return_value=payload):
            view = json.loads((await configuration(req)).body)
            self.assertEqual(view["branding"]["revision"], 2)
            self.assertEqual(view["adminEmails"], ["admin@example.org"])
            self.assertEqual(len(view["socialLinks"]), 1)
            self.assertEqual(update.await_args.args[0], {"_id": "deployment-configuration", "version": 1})
            payload["socialLinks"][1] = dict(link, url="https://other.test")
            with self.assertRaises(HTTPException) as error:
                await configuration(req)
            self.assertEqual(error.exception.status_code, 400)
            payload["socialLinks"] = []
            payload["privacyContact"] = {"dataControllerName": "Example", "privacyContactEmail": "é" * 122 + "@example.org"}
            with self.assertRaises(HTTPException) as error:
                await configuration(req)
            self.assertEqual(error.exception.status_code, 400)
            update.assert_awaited_once()
            self.assertEqual(self.find.return_value["branding"]["revision"], 2)

    async def test_operator_write_conflict_and_failure_leave_settings_untouched(self):
        req = self.request("/operator/configuration", "PUT", True)
        self.find.return_value["firebase"]["authenticationCredentialEnvelope"] = {"ciphertext": "private fixture"}
        update = self.database.deploymentConfigurations.update_one = AsyncMock(side_effect=[
            SimpleNamespace(matched_count=0), OperationFailure("write failed"),
            SimpleNamespace(matched_count=1), SimpleNamespace(matched_count=1),
        ])
        saved = {"adminEmails": ["admin@example.org"]}
        settings = self.database.appSettings.find_one_and_update = AsyncMock(side_effect=[saved, None])
        self.catalog.settings.side_effect = lambda: self.catalog.entries["settings"]
        data = {
            "adminEmails": ["Admin@example.org", "admin@example.org"], "socialLinks": [],
            "branding": {"productName": "New project", "logoUrl": "assets/logo/heart.webp"},
            "privacyContact": {"dataControllerName": "Example", "privacyContactEmail": "Privacy@example.org"},
            "integration": {"publicBaseUrl": "https://example.org/api/integrations/v1/"},
        }
        with patch.object(api, "body", return_value=data):
            with self.assertRaises(HTTPException) as error:
                await configuration(req)
            self.assertEqual(error.exception.status_code, 409)
            with self.assertRaises(OperationFailure):
                await configuration(req)
            settings.assert_not_awaited()
            self.assertEqual(self.catalog.entries, {})
            self.assertEqual(self.find.return_value["branding"]["revision"], 1)
            response = await configuration(req)
            self.assertNotIn(b"ciphertext", response.body)
            self.assertNotIn(b"private fixture", response.body)
            view = json.loads(response.body)
            self.assertEqual(view["branding"]["revision"], 2)
            self.assertEqual(view["adminEmails"], saved["adminEmails"])
            self.assertEqual(view["privacyContact"]["privacyContactEmail"], "privacy@example.org")
            self.assertEqual(view["integration"]["publicBaseUrl"], "https://example.org/api/integrations/v1")
            for query, change in (c.args for c in update.await_args_list):
                self.assertEqual(query, {"_id": "deployment-configuration", "version": 1})
                self.assertEqual(change["$inc"], {"version": 1})
                self.assertNotIn("firebase", change["$set"])
            settings.assert_awaited_once()
            query, change = settings.await_args.args
            self.assertEqual(query, {"settingsKey": "global"})
            self.assertTrue(change["$set"]["adminAccessEnabled"])
            self.assertEqual(change["$set"]["adminEmails"], saved["adminEmails"])
            with self.assertRaises(HTTPException) as error:
                await configuration(req)
            self.assertEqual(error.exception.status_code, 503)
            self.assertIs(self.catalog.entries["settings"], saved)
