import os
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree

sys.path.insert(0, str(Path("Scripts").resolve()))
from configure import configure, BUNDLE_ID, PRODUCT


class MobileConfigTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="build")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "MyScoutee").mkdir()
        (self.root / "MyScoutee/Info.plist").write_bytes(Path("MyScoutee/Info.plist").read_bytes())
        self.firebase = self.root / "GoogleService-Info.plist"
        self.sdk = dict(PROJECT_ID="test", GCM_SENDER_ID="123", GOOGLE_APP_ID="1:123:ios:demo",
                        API_KEY="test-value", BUNDLE_ID=BUNDLE_ID, CLIENT_ID="demo.apps.example",
                        REVERSED_CLIENT_ID="example.apps.demo")

    def read(self):
        return plistlib.loads((self.root / "build/Info.plist").read_bytes())

    def test_orientation_follows_the_product_setting(self):
        key = "UISupportedInterfaceOrientations"
        with patch.dict(PRODUCT, {"portraitOnly": "true"}):
            configure(self.root, "prod", "https://myscoutee.com")
            self.assertEqual(self.read()[key], ["UIInterfaceOrientationPortrait"])
        with patch.dict(PRODUCT):
            PRODUCT.pop("portraitOnly", None)
            configure(self.root, "prod", "https://myscoutee.com")
            self.assertIn("UIInterfaceOrientationLandscapeLeft", self.read()[key])

    def test_device_permissions_and_network_policy(self):
        configure(self.root, "local", "http://localhost:8080")
        local = self.read()
        for permission in ("Camera", "Microphone", "LocationWhenInUse", "PhotoLibrary"):
            self.assertTrue(local["NS" + permission + "UsageDescription"])
        self.assertEqual(local["NSAppTransportSecurity"], {"NSAllowsLocalNetworking": True})
        self.assertNotIn("CFBundleURLTypes", local)
        configure(self.root, "prod", "https://myscoutee.com")
        self.assertNotIn("NSAppTransportSecurity", self.read())
        for bad in ["http://myscoutee.com", "http://localhost:8080", "https://user@server", "https://server/path"]:
            with self.assertRaises(ValueError):
                configure(self.root, "prod", bad)

    def test_store_listing_is_optional_and_accepts_only_the_numeric_id(self):
        configure(self.root, "prod", "https://myscoutee.com")
        self.assertNotIn("AppStoreID", self.read())
        configure(self.root, "prod", "https://myscoutee.com", "123456")
        self.assertEqual(self.read()["AppStoreID"], "123456")
        with self.assertRaises(ValueError):
            configure(self.root, "prod", "https://myscoutee.com", "1234/other")

    def test_credentials_and_cleanup(self):
        self.firebase.write_bytes(plistlib.dumps(self.sdk))
        (self.root / "Facebook.plist").write_bytes(plistlib.dumps(dict(
            FacebookAppID="123", FacebookClientToken="client", FacebookAppSecret="never-bundle")))
        configure(self.root, "dev", "https://myscoutee.com")
        info = self.read()
        self.assertEqual(info["CFBundleURLTypes"][0]["CFBundleURLSchemes"], ["example.apps.demo", "fb123"])
        self.assertNotIn("FacebookAppSecret", info)
        self.assertNotIn("API_KEY", info)
        bundled = self.root / "build/AppResources/GoogleService-Info.plist"
        self.assertEqual(plistlib.loads(bundled.read_bytes()), self.sdk)
        self.firebase.unlink()
        configure(self.root, "dev", "https://myscoutee.com")
        self.assertFalse(bundled.exists())

    def test_wrong_project_config_is_rejected(self):
        for key in ["BUNDLE_ID", "REVERSED_CLIENT_ID", "PROJECT_ID", "API_KEY"]:
            self.firebase.write_bytes(plistlib.dumps({**self.sdk, key: ""}))
            with self.assertRaises(ValueError):
                configure(self.root, "prod", "https://myscoutee.com")

    def test_project_membership_and_distribution(self):
        proj = Path("MyScoutee.xcodeproj")
        project = (proj / "project.pbxproj").read_text()
        scheme = ElementTree.parse(proj / "xcshareddata/xcschemes/MyScoutee.xcscheme")
        for ref in scheme.findall(".//BuildableReference"):
            self.assertIn(ref.get("BlueprintIdentifier") + " /* MyScoutee */", project)
        for file in Path("MyScoutee").glob("*.swift"):
            self.assertIn('path = "' + file.name + '"', project)
        self.assertEqual(project.count('PRODUCT_BUNDLE_IDENTIFIER = "' + BUNDLE_ID + '"'), 2)
        self.assertIn('APS_ENVIRONMENT = "development"', project)
        self.assertIn('APS_ENVIRONMENT = "production"', project)
        entitlements = plistlib.loads(Path("MyScoutee/MyScoutee.entitlements").read_bytes())
        self.assertEqual(entitlements["aps-environment"], "$(APS_ENVIRONMENT)")
        notification = json.loads(Path("Tests/notification.apns").read_text())
        self.assertEqual(notification["Simulator Target Bundle"], BUNDLE_ID)
        self.assertEqual(notification["aps"]["sound"], "default")

    def test_compiled_application(self):
        html = Path("build/AppResources/index.html").read_text()
        if os.environ.get("FRONTEND_FRAMEWORK") == "react":
            self.assertIn('id="root"', html)
            self.assertNotIn('src="./assets/', html)
        else:
            self.assertIn("MyScouteeMobile", html)
            self.assertIn("ios-native", html)
            self.assertIn("X-MyScoutee-Mobile-Build", html)
        self.assertNotIn('<link rel="modulepreload"', html)
        self.assertNotIn('<script src="main-', html)
        module = html.split('<script type="module">', 1)[1].split('</script>', 1)[0]
        subprocess.run(["node", "--input-type=module", "--check"], input=module, text=True, check=True)
        for directory in ("build/AppResources", "build/Assets.xcassets"):
            self.assertFalse(list(Path(directory).rglob("*.p8")))


if __name__ == "__main__":
    unittest.main()
