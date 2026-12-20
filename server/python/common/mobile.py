"""Advertise a newer published build on mobile responses only."""

import os
import re
import time
from pathlib import Path

client = re.compile(rb"(?:^| )MyScouteeMobile/(Android|iOS) MyScouteeBuild/(apk|play|huawei|ios)/([1-9][0-9]{0,9})$")
overrides = Path(os.getenv("MOBILE_BUILD_FILE") or "/etc/myscoutee/update/mobile-builds.properties")
published = {}
expires = 0


def update(agent):
    global expires
    if b"MyScouteeBuild/" not in agent or not (found := client.search(agent)):
        return None
    platform, channel, installed = found.groups()
    if (platform == b"iOS") != (channel == b"ios"):
        return None
    now = time.monotonic()
    if now >= expires:
        expires = now + 5
        published.clear()
        try:
            for line in overrides.read_text(encoding="ascii").splitlines():
                key, sep, value = line.partition("=")
                if sep:
                    published[key.strip()] = value.strip()
        except (OSError, ValueError):
            published.clear()
    key = channel.decode()
    value = published.get(key, os.getenv("MOBILE_" + key.upper() + "_BUILD", "0"))
    if re.fullmatch("[0-9]{1,10}", value) and int(installed) < int(value) <= 2147483647:
        return channel + b"/" + str(int(value)).encode()
    return None
