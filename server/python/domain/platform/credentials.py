import base64
import hashlib
import os
import stat

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from starlette.exceptions import HTTPException


def firebase_enabled():
    return os.getenv("FIREBASE_ENABLED", str(os.getenv("SPRING_PROFILES_ACTIVE") == "prod")).lower() == "true"


def firebase_account_path():
    return os.getenv(
        "FIREBASE_SERVICE_ACCOUNT_PATH",
        "/run/secrets/firebase-service-account.json" if os.getenv("SPRING_PROFILES_ACTIVE") == "prod"
        else "../../secrets/firebase-service-account.json",
    )


def key():
    path = os.getenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", "/etc/myscoutee/configuration/deployment-master-key")
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError()
            raw = stream.read(4097)
        if len(raw) > 4096:
            raise ValueError()
        data = raw.strip()
        if len(data) == 64:
            value = bytes.fromhex(data.decode())
        else:
            try:
                value = base64.b64decode(data + b"=" * (-len(data) % 4), validate=True)
            except ValueError:
                if len(raw) != 32:
                    raise
                value = raw
        if len(value) != 32:
            raise ValueError()
        return AESGCM(value), "sha256:" + hashlib.sha256(value).hexdigest()
    except (ValueError, OSError):
        raise HTTPException(503)


def aad(purpose):
    return ("myscoutee/deployment-configuration/v1/" + purpose).encode()


def seal(purpose, value):
    cipher, kid = key()
    nonce = os.urandom(12)
    return {
        "algorithm": "AES-256-GCM",
        "keyId": kid,
        "nonce": base64.b64encode(nonce).decode(),
        "ciphertext": base64.b64encode(cipher.encrypt(nonce, value.encode(), aad(purpose))).decode(),
    }


def unseal(purpose, envelope):
    cipher, kid = key()
    try:
        if envelope["algorithm"] != "AES-256-GCM" or envelope["keyId"] != kid:
            raise ValueError()
        nonce = base64.b64decode(envelope["nonce"], validate=True)
        if len(nonce) != 12:
            raise ValueError()
        return cipher.decrypt(nonce, base64.b64decode(envelope["ciphertext"], validate=True), aad(purpose)).decode()
    except (InvalidTag, KeyError, ValueError, TypeError):
        raise HTTPException(503)
