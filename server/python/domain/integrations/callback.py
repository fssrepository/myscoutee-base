import base64
import hashlib
import hmac
import re
import ssl
import time
from http.client import HTTPSConnection
from ipaddress import ip_address
from socket import SOCK_STREAM, getaddrinfo
from urllib.parse import urlsplit


def public(host):
    address = ip_address(host)
    if getattr(address, "ipv4_mapped", None):
        address = address.ipv4_mapped
    b = address.packed
    if not address.is_global or address.is_multicast or address.is_reserved:
        return False
    if len(b) == 4:
        return b[:2] != b"\xc0\x00" and b[:3] != b"\xc0\x58\x63" and int(b[0]) < 224
    return (
        (b[0] & 224) == 32
        and b[:2] != b"\x20\x02"
        and not (b[:2] == b"\x20\x01" and b[2] < 2)
        and not (b[:2] == b"\x3f\xff" and b[2] < 16)
    )


def address(url):
    u = urlsplit(url)
    if (
        len(url) > 2048
        or re.search(r"[\s\\#\x00-\x1f]", url)
        or u.scheme != "https"
        or not u.hostname
        or u.username is not None
        or u.port not in (443, None)
        or "%" in u.hostname
    ):
        raise ValueError()
    if (":" in u.hostname or re.fullmatch(r"[0-9.]+", u.hostname)) and not public(u.hostname):
        raise ValueError()
    return u


def secret_key(value):
    if not isinstance(value, str) or len(value) > 96 or not re.fullmatch(r"whsec_[A-Za-z0-9+/]+={0,2}", value):
        raise ValueError()
    raw = value[6:]
    key = base64.b64decode(raw + "=" * (-len(raw) % 4), validate=True)
    if not 24 <= len(key) <= 64:
        raise ValueError()
    return key


def send(url, subscription, mid, keys, body):
    u = address(url)
    data = body.encode()
    if len(data) > 262144:
        raise ValueError()
    hosts = getaddrinfo(u.hostname, 443, type=SOCK_STREAM)
    if not hosts or not all(public(h[4][0]) for h in hosts):
        raise ValueError()
    ts = str(int(time.time()))
    signed = (mid + "." + ts + ".").encode() + data
    signatures = [
        "v1," + base64.b64encode(hmac.new(secret_key(k), signed, hashlib.sha256).digest()).decode() for k in keys
    ]
    headers = {
        "webhook-id": mid,
        "webhook-timestamp": ts,
        "webhook-signature": " ".join(signatures),
        "X-MCP-Subscription-Id": subscription,
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    conn = HTTPSConnection(u.hostname, 443, timeout=5, context=ssl.create_default_context())
    connect = conn._create_connection
    conn._create_connection = lambda addr, *args, **kw: connect((hosts[0][4][0], addr[1]), *args, **kw)
    try:
        conn.request("POST", (u.path or "/") + ("?" + u.query if u.query else ""), data, headers)
        response = conn.getresponse()
        return response.status, response.read(65537)
    finally:
        conn.close()
