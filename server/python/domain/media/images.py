import ssl
import subprocess
from http.client import HTTPConnection, HTTPSConnection
from ipaddress import ip_address
from socket import SOCK_STREAM, getaddrinfo
from urllib.parse import urljoin, urlsplit


def download(url):
    try:
        for _ in range(4):
            parts = urlsplit(url)
            if parts.scheme not in ("https", "http") or not parts.hostname or parts.username is not None:
                return
            port = parts.port or (443 if parts.scheme == "https" else 80)
            hosts = getaddrinfo(parts.hostname, port, type=SOCK_STREAM)
            if not hosts or not all(
                ip_address(a[4][0]).is_global and not ip_address(a[4][0]).is_multicast for a in hosts
            ):
                return
            # Connect to the checked address, keeping the original TLS and Host names.
            connection = (
                HTTPSConnection(parts.hostname, port, timeout=8, context=ssl.create_default_context())
                if parts.scheme == "https"
                else HTTPConnection(parts.hostname, port, timeout=8)
            )
            connect = connection._create_connection
            connection._create_connection = lambda addr, *args, **kw: connect((hosts[0][4][0], addr[1]), *args, **kw)
            try:
                connection.request(
                    "GET",
                    (parts.path or "/") + ("?" + parts.query if parts.query else ""),
                    headers={"Accept": "image/jpeg,image/png,image/webp,image/gif"},
                )
                response = connection.getresponse()
                if 300 <= response.status < 400 and response.getheader("Location"):
                    url = urljoin(url, response.getheader("Location"))
                    continue
                mime = response.getheader("Content-Type", "").split(";")[0].lower()
                if response.status != 200 or mime not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
                    return
                data = response.read((10 << 20) + 1)
                if data and len(data) <= 10 << 20:
                    return data, mime, "image"
                return
            finally:
                connection.close()
    except (ValueError, OSError):
        return


def convert(data, mime):
    images = {}
    for kind, size, quality in (("small", "128", "76"), ("medium", "640", "82"), ("large", "1280", "86")):
        try:
            result = subprocess.run(
                [
                    "convert",
                    mime.split("/")[1] + ":-[0]",
                    "-auto-orient",
                    "-strip",
                    "-resize",
                    f"{size}x{size}>",
                    "-quality",
                    quality,
                    "webp:-",
                ],
                input=data,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=12,
                check=True,
            )
        except subprocess.SubprocessError:
            raise ValueError()
        if not result.stdout:
            raise ValueError()
        images[kind] = result.stdout
    return images
