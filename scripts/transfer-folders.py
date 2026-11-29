#!/usr/bin/env python3
"""Resume and verify an explicitly selected POSIX folder copy with rsync 3."""
import argparse
import contextlib
import datetime
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import uuid


class TransferError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def timestamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def encoded(value):
    return (json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":")) + "\n").encode()


def save(path, value):
    fd, tmp = tempfile.mkstemp(prefix=".save-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(encoded(value))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        if os.path.lexists(tmp):
            os.unlink(tmp)


def load(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "r", encoding="utf-8") as stream:
        return json.load(stream)


def digest(entries):
    return hashlib.sha256(encoded(entries)).hexdigest()


def identity(info):
    return [info.st_dev, info.st_ino]


def binding(source):
    return {"path": str(source), "node": socket.gethostname(), "uid": os.geteuid(),
            "inode": identity(source.stat())}


def checked_directory(path):
    if path.is_symlink():
        raise TransferError("unsupported_root", f"Select the directory itself: {path}")
    resolved = path.resolve(strict=True)
    if not resolved.is_dir():
        raise TransferError("unsupported_root", f"Expected a directory: {path}")
    return resolved


def job_path(path):
    if path.is_symlink() or path.name in ("", ".", ".."):
        raise TransferError("unsupported_root", f"Select a new job directory: {path}")
    return checked_directory(path.parent) / path.name


def disjoint(left, right):
    if left == right or left in right.parents or right in left.parents:
        raise TransferError("overlapping_roots", "The source, job and restore roots must be separate.")


@contextlib.contextmanager
def locked(root, *, create=False, shared=False):
    created = False
    if create:
        try:
            root.mkdir(mode=0o700)
            created = True
        except FileExistsError:
            pass
    fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise TransferError("unsafe_job", "Use an owner-only job directory on a POSIX filesystem.")
        try:
            fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise TransferError("job_busy", "An existing process owns this job.") from exc
        if not created and not (root / "job.json").is_file():
            raise TransferError("destination_conflict", "The selected directory is not a Reach transfer job.")
        yield fd, created
    finally:
        os.close(fd)


def inventory(root):
    entries = []
    hardlinks = {}

    def scan(fd, prefix):
        with os.scandir(fd) as listing:
            names = sorted((entry.name for entry in listing), key=os.fsencode)
        for name in names:
            key = f"{prefix}/{name}" if prefix else name
            before = os.stat(name, dir_fd=fd, follow_symlinks=False)
            entry = {"path": key}
            if stat.S_ISLNK(before.st_mode):
                target = os.readlink(name, dir_fd=fd)
                if os.path.isabs(target) or ".." in target.split("/"):
                    raise TransferError("unsupported_link", f"Link target leaves the supported link scope: {key}")
                entry.update(kind="symlink", target=target)
            elif stat.S_ISDIR(before.st_mode):
                entry.update(kind="directory", mode=stat.S_IMODE(before.st_mode), mtime=int(before.st_mtime_ns // 10**9))
                child = os.open(name, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    scan(child, key)
                finally:
                    os.close(child)
            elif stat.S_ISREG(before.st_mode):
                flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
                file_fd = os.open(name, flags, dir_fd=fd)
                with os.fdopen(file_fd, "rb") as stream:
                    opened = os.fstat(file_fd)
                    if not stat.S_ISREG(opened.st_mode) or identity(before) != identity(opened):
                        raise TransferError("source_changed", f"Entry changed before it could be read: {key}")
                    sha = hashlib.sha256()
                    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                        sha.update(chunk)
                    after = os.fstat(file_fd)
                    if (before.st_size, before.st_ctime_ns) != (after.st_size, after.st_ctime_ns):
                        raise TransferError("source_changed", f"Entry changed while being read: {key}")
                entry.update(kind="file", size=before.st_size, sha256=sha.hexdigest(),
                             mode=stat.S_IMODE(before.st_mode), mtime=int(before.st_mtime_ns // 10**9))
                if before.st_nlink > 1:
                    link_key = tuple(identity(before))
                    if link_key in hardlinks:
                        entry["hardlink_to"] = hardlinks[link_key]
                    else:
                        hardlinks[link_key] = key
            else:
                raise TransferError("unsupported_entry", f"Unsupported special file in requested scope: {key}")
            if before.st_mode & (stat.S_ISUID | stat.S_ISGID | stat.S_ISVTX):
                raise TransferError("unsupported_mode", f"Special mode bits require a separate backup method: {key}")
            entries.append(entry)

    root_fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        scan(root_fd, "")
    finally:
        os.close(root_fd)
    return entries


def compare(expected, actual, code):
    if expected == actual:
        return
    old = {item["path"]: item for item in expected}
    new = {item["path"]: item for item in actual}
    missing = sorted(old.keys() - new.keys())
    extra = sorted(new.keys() - old.keys())
    changed = sorted(name for name in old.keys() & new.keys() if old[name] != new[name])
    raise TransferError(code, f"Inventory mismatch: missing={len(missing)}, extra={len(extra)}, "
                              f"changed={len(changed)}. First entries: {(missing + extra + changed)[:3]!r}")


def read_job(root, expected_digest=None):
    job = load(root / "job.json")
    if job.get("format") != 1 or job.get("kind") not in ("copy", "restore", "received"):
        raise TransferError("invalid_job", "Expected a Reach folder transfer job.")
    if expected_digest is not None:
        if expected_digest != job.get("manifestSha256"):
            raise TransferError("invalid_manifest", "The job does not match the supplied source inventory digest.")
    elif job.get("jobRoot") != binding(root):
        raise TransferError("job_identity_changed", "The job identity or mounting location changed. "
                            "For read-only verification or restore, supply the original inventory digest.")
    return job


def read_manifest(root, job):
    manifest = load(root / "manifest.json")
    if digest(manifest) != job.get("manifestSha256"):
        raise TransferError("invalid_manifest", "The stored source manifest failed its SHA-256 check.")
    return manifest


def verify(root, job):
    if job.get("status") != "verified":
        raise TransferError("incomplete_job", "Resume this job to finish the transfer and verify its contents.")
    manifest = read_manifest(root, job)
    compare(manifest, inventory(root / "data"), "destination_changed")
    return manifest


def rsync_binary():
    executable = shutil.which("rsync")
    version = subprocess.run([executable, "--version"], capture_output=True, text=True) if executable else None
    if not version or version.returncode or not re.search(r"rsync\s+version [3-9]\.", version.stdout):
        raise TransferError("missing_dependency", "Install rsync 3.x and make it available on PATH.")
    return executable


def run_rsync(executable, source, root, bandwidth, lock_fd):
    # '--' and absolute local paths keep path arguments outside rsync option/remote syntax.
    args = [executable, "--recursive", "--links", "--hard-links", "--times", "--perms", "--sparse",
            "--partial", "--no-whole-file", "--checksum", "--stats", f"--temp-dir={root / 'scratch'}"]
    if bandwidth:
        args.append(f"--bwlimit={bandwidth}")
    args += ["--", f"{source}/", f"{root / 'data'}/"]
    # Let rsync keep a reusable partial file and release the job lock after an interruption.
    child = subprocess.Popen(args, env={**os.environ, "LC_ALL": "C"}, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, errors="replace", pass_fds=(lock_fd,))
    previous = {}
    def forward(signum, _frame):
        if child.poll() is None:
            child.send_signal(signum)
    try:
        for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            previous[signum] = signal.signal(signum, forward)
        output, error = child.communicate()
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)
    if child.returncode:
        code = "interrupted" if child.returncode in (20, -signal.SIGINT, -signal.SIGTERM) else "transfer_failed"
        if "No space left on device" in error:
            code = "insufficient_space"
        elif "Permission denied" in error or "Operation not permitted" in error:
            code = "permission_denied"
        elif child.returncode in (10, 30, 35) or any(text in error for text in (
                "Stale file handle", "Connection timed out", "Connection reset by peer",
                "Network is unreachable", "Network is down", "Transport endpoint is not connected")):
            code = "temporary_connection_failure"
        raise TransferError(code, f"rsync exited {child.returncode}. Resume the same job. {error.strip()[-600:]}")
    metrics = {}
    for field, key in (("Literal data", "literalBytes"), ("Matched data", "matchedBytes"),
                       ("Number of regular files transferred", "filesTransferred")):
        match = re.search(rf"^{field}: ([\d,]+)", output, re.MULTILINE)
        if match:
            metrics[key] = int(match.group(1).replace(",", ""))
    return metrics


def bytes_needed(source, destination, manifest):
    # A sparse-capable target can store holes without reserving the entire logical file.
    with tempfile.TemporaryFile(dir=destination) as probe:
        probe.seek(1024 * 1024)
        probe.write(b"x")
        probe.flush()
        sparse = os.fstat(probe.fileno()).st_blocks * 512 < 1024 * 1024
    total = 0
    for entry in manifest:
        if entry["kind"] == "file" and "hardlink_to" not in entry:
            size = entry["size"]
            if sparse:
                allocated = (source / entry["path"]).lstat().st_blocks * 512
                size = min(size, allocated)
            total += size
    return total


def copy(source, root, bandwidth, *, parent_manifest=None, parent_id=None):
    disjoint(source, root)
    exe = rsync_binary()
    with locked(root, create=True) as (lock_fd, created):
        kind = "restore" if parent_manifest is not None else "copy"
        source_id = binding(source)
        if created:
            job = {"format": 1, "id": str(uuid.uuid4()), "source": source_id, "jobRoot": binding(root),
                   "kind": kind, "parentJob": parent_id, "status": "planning", "createdAt": timestamp()}
            save(root / "job.json", job)
        else:
            job = read_job(root)
            if job["source"] != source_id or job["kind"] != kind or job["parentJob"] != parent_id:
                raise TransferError("source_identity_changed", "Use the original source, job and restore roots.")
        current = inventory(source)
        if parent_manifest is not None:
            compare(parent_manifest, current, "backup_changed")
        if job.get("manifestSha256"):
            manifest = read_manifest(root, job)
            compare(manifest, current, "source_changed")
        else:
            manifest = current
            save(root / "manifest.json", manifest)
            job["manifestSha256"] = digest(manifest)
            save(root / "job.json", job)
        if job["status"] == "verified":
            verify(root, job)
            return summary(job, manifest, True)
        for directory in (root / "data", root / "scratch"):
            directory.mkdir(mode=0o700, exist_ok=True)
            checked_directory(directory)
        if job["status"] == "planning":
            if shutil.disk_usage(root).free < bytes_needed(source, root / "scratch", manifest):
                raise TransferError("insufficient_space", "The destination lacks space for the planned copy.")
        resumed = job["status"] == "copying"
        job.update(status="copying", lastStartedAt=timestamp())
        save(root / "job.json", job)
        started = time.monotonic()
        for attempt in range(1, 4):
            if binding(source) != source_id or binding(root) != job["jobRoot"]:
                raise TransferError("job_identity_changed", "The source or destination changed during transfer.")
            try:
                metrics = run_rsync(exe, source, root, bandwidth, lock_fd)
                break
            except TransferError as exc:
                if exc.code != "temporary_connection_failure" or attempt == 3:
                    raise
                time.sleep(attempt)
        compare(manifest, inventory(source), "source_changed")
        compare(manifest, inventory(root / "data"), "destination_mismatch")
        if binding(source) != source_id or binding(root) != job["jobRoot"]:
            raise TransferError("job_identity_changed", "The source or destination changed during verification.")
        metrics["attempts"] = attempt
        job.update(status="verified", verifiedAt=timestamp(), lastAttempt={**metrics,
                   "seconds": round(time.monotonic() - started, 3), "resumed": resumed})
        save(root / "job.json", job)
        return summary(job, manifest)


def summary(job, manifest, reused=False):
    return {"status": "verified", "kind": job["kind"], "jobId": job["id"], "entries": len(manifest),
            "files": sum(e["kind"] == "file" for e in manifest), "inventorySha256": job["manifestSha256"],
            "logicalBytes": sum(e.get("size", 0) for e in manifest), "reusedVerifiedJob": reused,
            "lastAttempt": job.get("lastAttempt"), "verifiedAt": timestamp()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("copy", help="Copy a folder. Repeat with the same paths to resume.")
    start.add_argument("source", type=Path)
    start.add_argument("job", type=Path, help="New private job directory under an existing destination.")
    check = commands.add_parser("verify", help="Re-read the job data and compare it with the pinned source inventory.")
    check.add_argument("job", type=Path)
    restore = commands.add_parser("restore", help="Restore and verify into a separate new job directory.")
    restore.add_argument("job", type=Path)
    restore.add_argument("target", type=Path)
    for cmd in (check, restore):
        cmd.add_argument("--expect-sha256", help="Pin the original inventory digest when reading a moved job.")
    for cmd in (start, restore):
        cmd.add_argument("--bwlimit", type=int, help="Limit rsync bandwidth in KiB/s.")
    args = parser.parse_args()
    if getattr(args, "bwlimit", None) is not None and args.bwlimit <= 0:
        parser.error("--bwlimit must be positive")
    if getattr(args, "expect_sha256", None) is not None and not re.fullmatch(r"[0-9a-f]{64}", args.expect_sha256):
        parser.error("--expect-sha256 requires the original 64-character lowercase inventory SHA-256")
    root = job_path(args.job)
    if args.command == "copy":
        return copy(checked_directory(args.source), root, args.bwlimit)
    with locked(root, shared=True):
        job = read_job(root, args.expect_sha256)
        manifest = verify(root, job)
        if args.command == "verify":
            return summary(job, manifest, True)
        target = job_path(args.target)
        disjoint(root, target)
        if job["source"].get("node") == socket.gethostname() and job["source"].get("path"):
            disjoint(Path(job["source"]["path"]), target)
        return copy(root / "data", target, args.bwlimit, parent_manifest=manifest, parent_id=job["id"])


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=True))
    except (TransferError, OSError, ValueError, KeyError) as exc:
        code = getattr(exc, "code", "io_error")
        if isinstance(exc, OSError):
            code = {errno.ENOSPC: "insufficient_space", errno.EACCES: "permission_denied",
                    errno.EPERM: "permission_denied", errno.EROFS: "read_only"}.get(exc.errno, "io_error")
        print(json.dumps({"status": "incomplete", "code": code, "detail": str(exc)}, ensure_ascii=True),
              file=sys.stderr)
        sys.exit(1)
