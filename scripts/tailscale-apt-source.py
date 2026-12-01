"""Install only the pinned official Tailscale APT source on supported Ubuntu releases."""
import hashlib
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import urllib.request
from urllib.parse import urlsplit

RELEASES = {"focal", "jammy", "noble"}
# Official pkgs.tailscale.com/stable/ubuntu/{focal,jammy,noble}.noarmor.gpg
# Primary fingerprint: 2596A99EAAB33821893C0A79458CA832957F5868.
KEY_SHA256 = "3e03dacf222698c60b8e2f990b809ca1b3e104de127767864284e6c228f1fb39"


def matches(target, content):
    try:
        metadata = target.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_size != len(content) or target.read_bytes() != content:
        raise ValueError("Existing APT source or key differs")
    return True


def publish(target, content):
    if matches(target, content):
        return
    # Staging in the destination directory makes the no-clobber publication atomic.
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".kora-tailscale-") as staging:
        staging.write(content)
        staging.flush()
        os.fchmod(staging.fileno(), 0o644)
        try:
            os.link(staging.name, target)
        except FileExistsError:
            if not matches(target, content):
                raise


def configure(release, key, apt, keyrings):
    target = apt / "sources.list.d/tailscale.list"
    keyfile = keyrings / "tailscale-archive-keyring.gpg"
    entry = ("# Tailscale packages for ubuntu " + release + "\n"
             "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] "
             "https://pkgs.tailscale.com/stable/ubuntu " + release + " main\n").encode()
    source_files = [apt / "sources.list", *target.parent.glob("*.list"), *target.parent.glob("*.sources")]
    for other in source_files:
        if other == target or not other.exists():
            continue
        for line in other.read_bytes().splitlines():
            if re.search(rb"(?:pkgs|dl)\.tailscale\.com/", line.split(b"#", 1)[0], re.I):
                raise ValueError("Another Tailscale APT source exists")
    matches(keyfile, key)
    matches(target, entry)
    publish(keyfile, key)
    publish(target, entry)


class OfficialRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if target.scheme != "https" or target.hostname not in {"pkgs.tailscale.com", "dl.tailscale.com"}:
            raise ValueError("Untrusted Tailscale redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def main():
    operation, release = sys.argv[1:]
    if release not in RELEASES or operation not in ("fetch", "install"):
        raise ValueError("Unsupported release or operation")
    url = "https://pkgs.tailscale.com/stable/ubuntu/" + release + ".noarmor.gpg"
    if operation == "fetch":
        with urllib.request.build_opener(OfficialRedirect()).open(url, timeout=8) as response:
            if not response.geturl().startswith("https://"):
                raise ValueError("HTTPS required")
            key = response.read(65537)
    else:
        key = sys.stdin.buffer.read(65537)
    if hashlib.sha256(key).hexdigest() != KEY_SHA256:
        raise ValueError("Unexpected Tailscale signing key")
    if operation == "fetch":
        sys.stdout.buffer.write(key)
    else:
        configure(release, key, Path("/etc/apt"), Path("/usr/share/keyrings"))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError):
        sys.exit(1)
