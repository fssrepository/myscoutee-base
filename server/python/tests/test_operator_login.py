import hashlib
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from starlette.exceptions import HTTPException
from base.domain.accounts.identity import password, proof, verify
from base.domain.platform.credentials import firebase_account_path, firebase_enabled


class OperatorLoginTests(unittest.IsolatedAsyncioTestCase):
    @patch.dict(os.environ, SPRING_PROFILES_ACTIVE="prod")
    def test_firebase_defaults_and_login_without_project(self):
        for name in ("FIREBASE_ENABLED", "FIREBASE_SERVICE_ACCOUNT_PATH"):
            os.environ.pop(name, None)
        self.assertTrue(firebase_enabled())
        self.assertEqual(firebase_account_path(), "/run/secrets/firebase-service-account.json")
        os.environ["SPRING_PROFILES_ACTIVE"] = "dev"
        self.assertFalse(firebase_enabled())
        self.assertEqual(firebase_account_path(), "../../secrets/firebase-service-account.json")
        os.environ["FIREBASE_SERVICE_ACCOUNT_PATH"] = "/mock.json"
        with patch("base.domain.accounts.identity.Path.read_text", return_value="{}") as read:
            for enabled in ("false", "TRUE"):
                os.environ["FIREBASE_ENABLED"] = enabled
                self.assertEqual(firebase_enabled(), enabled == "TRUE")
                self.assertEqual(firebase_account_path(), "/mock.json")
                with self.assertRaises(HTTPException) as error:
                    verify("fixture", {})
                self.assertEqual(error.exception.status_code, 401)
            read.assert_called_once()

    async def test_fixed_window_expires_and_success_resets_failures(self):
        email = "operator-0123456789abcdef01234567@deployment.invalid"
        digest = hashlib.sha256(b"fixture").hexdigest()
        key = "login:bootstrap:" + hashlib.sha256(f"{email}:{digest}".encode()).hexdigest()
        req = MagicMock(headers={}, query_params={})
        req.url.scheme = "http"
        redis = req.app.state.redis
        tx = redis.pipeline.return_value
        count, now, until, race = 0, 0, None, False

        def clear(actual):
            nonlocal count, until
            self.assertEqual(actual, key)
            count, until = 0, None

        def get(actual):
            self.assertEqual(actual, key)
            if until is not None and now >= until:
                clear(actual)
            return count

        def execute():
            nonlocal count, until
            redis.pipeline.assert_called_with(transaction=True)
            tx.incr.assert_called_with(key)
            tx.expire.assert_called_with(key, 60, nx=True)
            if until is None:
                until = now + 60
            count = 6 if race else count + 1
            return count, True

        redis.get = AsyncMock(side_effect=get)
        redis.delete = AsyncMock(side_effect=clear)
        tx.execute = AsyncMock(side_effect=execute)

        async def reject(status, raw="wrong", **extra):
            with self.assertRaises(HTTPException) as error:
                await proof(req, dict(email=email, password=raw) | extra)
            self.assertEqual(error.exception.status_code, status)

        with patch.dict(os.environ, OPERATOR_USER=email, OPERATOR_BOOTSTRAP_EMAIL=email,
                        OPERATOR_BOOTSTRAP_PASSWORD_SHA256=digest, OPERATOR_BOOTSTRAP_ALLOW_INSECURE="false"):
            await reject(426)
            req.headers["x-forwarded-proto"] = "HTTPS, http"
            await reject(404, email="other@example.org")
            await reject(400, "😀" * 257)
            await reject(400, False)
            await reject(400, provider="😀" * 17)
            await reject(400, email="😀" * 128 + "@test.org")
            await reject(401, "   ")
            redis.get.assert_not_awaited()
            await reject(401, "😀" * 256, provider="😀" * 16)
            now = 50
            for _ in range(4):
                await reject(401)
            now = 59
            await reject(429, "fixture")
            self.assertEqual(until, 60)
            now = 60
            await reject(401)
            req.url.scheme = "https"
            await password(req, email, "fixture")
            redis.delete.assert_awaited_once_with(key)
            self.assertEqual(count, 0)
            race = True
            await reject(429)
