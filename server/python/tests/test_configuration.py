import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from base.domain.platform.configuration import configuration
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
