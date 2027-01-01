import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from base.domain.platform.configuration import configuration
from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request


class ConfigurationTests(unittest.IsolatedAsyncioTestCase):
    async def test_deployment_landing_entry(self):
        doc = {"schemaVersion": "1.6.2", "version": 1, "branding": {"productName": "Sample", "homeLabel": "Home"}}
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
        doc = {"schemaVersion": "1.6.2", "version": 1, "branding": {"productName": "Sample", "homeLabel": "Home"}}
        for mode, stored, status in (
            ("demo", None, 204),
            ("inactive", doc, 204),
            ("missing", None, 503),
            ("error", OperationFailure("read"), 503),
            ("unsupported", dict(doc, schemaVersion="1.6.1+build"), 503),
            ("incomplete", dict(doc, firebase={"active": True}), 503),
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
