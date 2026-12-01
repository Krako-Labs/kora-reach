#!/usr/bin/env python3
"""Resume and verify an explicitly selected POSIX folder copy with rsync 3."""
import argparse
import contextlib
import ctypes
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


MAX_MANIFEST_BYTES = 64 * 1024 ** 2
MAX_CONTROL_BYTES = 64 * 1024
ZERO_CHUNK = bytes(1024 * 1024)


class TransferError(Exception):
    def __init__(self, code, message, counts=None):
        super().__init__(message)
        self.code = code
        self.counts = counts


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


def load(path, limit=MAX_CONTROL_BYTES):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise TransferError("invalid_metadata", "Metadata must be a regular file within the size limit.")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise TransferError("invalid_metadata", "Metadata exceeded the size limit.")
        return json.loads(raw)
    finally:
        os.close(fd)


def error_report(exc):
    if isinstance(exc, TransferError):
        report = {"status": "incomplete", "code": exc.code, "detail": str(exc)}
        if exc.counts is not None:
            report["counts"] = exc.counts
        return report
    if isinstance(exc, OSError):
        code, message = {
            errno.ENOSPC: ("insufficient_space", "The filesystem lacks space for this operation."),
            errno.EACCES: ("permission_denied", "The current account cannot access the requested scope."),
            errno.EPERM: ("permission_denied", "The current account cannot access the requested scope."),
            errno.EROFS: ("read_only", "The selected filesystem is read-only."),
            errno.ENOENT: ("missing_entry", "A required entry was unavailable."),
            errno.ELOOP: ("invalid_metadata", "An expected regular file or directory was a symbolic link."),
        }.get(exc.errno, ("io_error", "The operating system could not complete the requested operation."))
        return {"status": "incomplete", "code": code, "detail": message}
    return {"status": "incomplete", "code": "invalid_metadata", "detail": "The transfer metadata is invalid."}


def digest(entries):
    return hashlib.sha256(encoded(entries)).hexdigest()


def identity(info):
    return [info.st_dev, info.st_ino]


def binding(source):
    return {"path": str(source), "node": socket.gethostname(), "uid": os.geteuid(),
            "inode": identity(source.stat())}


def checked_directory(path):
    if path.is_symlink():
        raise TransferError("unsupported_root", "Select the directory itself.")
    resolved = path.resolve(strict=True)
    if not resolved.is_dir():
        raise TransferError("unsupported_root", "Select an existing directory.")
    return resolved


def job_path(path):
    if path.is_symlink() or path.name in ("", ".", ".."):
        raise TransferError("unsupported_root", "Select a new job directory.")
    return checked_directory(path.parent) / path.name


def disjoint(left, right):
    if left == right or left in right.parents or right in left.parents:
        raise TransferError("overlapping_roots", "The source, job and restore roots must be separate.")


def publish_initial_job(root, initial):
    # Unlike rename(), these OS operations never replace an existing empty directory.
    if sys.platform == "darwin":
        name, flag = "renameatx_np", 4  # RENAME_EXCL
    elif sys.platform.startswith("linux"):
        name, flag = "renameat2", 1  # RENAME_NOREPLACE
    else:
        name, flag = "", 0
    rename = getattr(ctypes.CDLL(None, use_errno=True), name, None) if name else None
    if rename is None:
        raise TransferError("atomic_create_unavailable", "Choose a macOS or Linux destination supporting exclusive directory rename.")
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    parent = os.open(root.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        with tempfile.TemporaryDirectory(prefix=".kora-transfer-init-", dir=root.parent) as temporary:
            stage = Path(temporary)
            # The directory keeps its inode when the completed reservation moves into place.
            job_root = {**binding(stage), "path": str(root)}
            save(stage / "job.json", {**initial, "jobRoot": job_root})
            if rename(parent, os.fsencode(stage.name), parent, os.fsencode(root.name), flag):
                code = ctypes.get_errno()
                if code in (errno.EEXIST, errno.ENOTEMPTY):
                    return  # A competing initializer won. The caller validates its job.
                if code in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
                    raise TransferError("atomic_create_unavailable", "Select a destination filesystem supporting exclusive directory rename.")
                raise OSError(code, os.strerror(code))
    finally:
        os.close(parent)


@contextlib.contextmanager
def locked(root, *, initial=None, shared=False):
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    try:
        fd = os.open(root, flags)
    except FileNotFoundError:
        if initial is None:
            raise
        publish_initial_job(root, initial)
        fd = os.open(root, flags)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise TransferError("unsafe_job", "Use an owner-only job directory on a POSIX filesystem.")
        try:
            fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise TransferError("job_busy", "An existing process owns this job.") from exc
        if not (root / "job.json").is_file():
            raise TransferError("destination_conflict", "The selected directory is not a Reach transfer job.")
        if initial is not None:
            # A retry after a failed parent flush must make the published name durable too.
            parent = os.open(root.parent, flags)
            try:
                flush_destination(parent)
            finally:
                os.close(parent)
        yield fd
    finally:
        os.close(fd)


def flush_destination(fd):
    try:
        os.fsync(fd)
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            raise TransferError("insufficient_space", "The destination could not persist the transfer.") from exc
        raise TransferError("durability_unavailable", "The destination could not flush the verified contents.") from exc


def inventory(root, *, durable=False, storage=None):
    entries = []
    hardlinks = {}
    synced_links = set()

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
                    raise TransferError("unsupported_link", "A symbolic link leaves the supported scope.")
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
                        raise TransferError("source_changed", "An entry changed before it could be read.")
                    sha = hashlib.sha256()
                    nonzero_bytes = 0
                    for chunk in iter(lambda: stream.read(len(ZERO_CHUNK)), b""):
                        sha.update(chunk)
                        if storage is not None and chunk != ZERO_CHUNK[:len(chunk)]:
                            nonzero_bytes += len(chunk)
                    if storage is not None:
                        storage[key] = nonzero_bytes
                    after = os.fstat(file_fd)
                    if (before.st_size, before.st_ctime_ns) != (after.st_size, after.st_ctime_ns):
                        raise TransferError("source_changed", "An entry changed while being read.")
                    file_key = tuple(identity(after))
                    if durable and (after.st_nlink == 1 or file_key not in synced_links):
                        flush_destination(file_fd)
                        if after.st_nlink > 1:
                            synced_links.add(file_key)
                entry.update(kind="file", size=before.st_size, sha256=sha.hexdigest(),
                             mode=stat.S_IMODE(before.st_mode), mtime=int(before.st_mtime_ns // 10**9))
                if before.st_nlink > 1:
                    link_key = tuple(identity(before))
                    if link_key in hardlinks:
                        entry["hardlink_to"] = hardlinks[link_key]
                    else:
                        hardlinks[link_key] = key
            else:
                raise TransferError("unsupported_entry", "The selected scope includes an unsupported special file.")
            if before.st_mode & (stat.S_ISUID | stat.S_ISGID | stat.S_ISVTX):
                raise TransferError("unsupported_mode", "The selected scope includes unsupported special mode bits.")
            entries.append(entry)
        if durable:
            flush_destination(fd)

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
    counts = {"missing": len(old.keys() - new.keys()), "extra": len(new.keys() - old.keys()),
              "changed": sum(old[name] != new[name] for name in old.keys() & new.keys())}
    detail = ", ".join(f"{key}={value}" for key, value in counts.items())
    raise TransferError(code, f"Inventory mismatch: {detail}.", counts)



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
    manifest = load(root / "manifest.json", MAX_MANIFEST_BYTES)
    if not isinstance(manifest, list):
        raise TransferError("invalid_manifest", "Expected a source inventory list.")
    if digest(manifest) != job.get("manifestSha256"):
        raise TransferError("invalid_manifest", "The stored source manifest failed its SHA-256 check.")
    return manifest


def verify(root, job, *, storage=None):
    if job.get("status") != "verified":
        raise TransferError("incomplete_job", "Resume this job to finish the transfer and verify its contents.")
    manifest = read_manifest(root, job)
    compare(manifest, inventory(root / "data", storage=storage), "destination_changed")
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
        raise TransferError(code, f"rsync exited {child.returncode}. Resume the same job after resolving this condition.")
    metrics = {}
    for field, key in (("Literal data", "literalBytes"), ("Matched data", "matchedBytes"),
                       ("Number of regular files transferred", "filesTransferred")):
        match = re.search(rf"^{field}: ([\d,]+)", output, re.MULTILINE)
        if match:
            metrics[key] = int(match.group(1).replace(",", ""))
    return metrics


def sparse_allocation_ratio(destination):
    # Native seek support does not establish how rsync writes holes on this filesystem.
    # Probe the actual writer used by the job. A ratio of one reserves the whole logical size.
    with tempfile.TemporaryDirectory(dir=destination) as temporary:
        source = Path(temporary) / "probe"
        copied = Path(temporary) / "copy"
        with source.open("xb") as probe:
            probe.write(b"k")
            probe.seek(16 * 1024**2 - 1)
            probe.write(b"k")
        proc = subprocess.run([rsync_binary(), "--sparse", "--no-whole-file", "--checksum",
                               "--", str(source), str(copied)], capture_output=True)
        if proc.returncode:
            return 1.0
        info = copied.stat()
        allocated = info.st_blocks * 512
        if allocated <= 64 * 1024:
            return 0.0
        return min(1.0, 2 * allocated / info.st_size)


def bytes_needed(manifest, storage, hole_ratio):
    total = 0
    for entry in manifest:
        if entry["kind"] == "file" and "hardlink_to" not in entry:
            logical = entry["size"]
            contents = storage[entry["path"]]
            total += contents + int((logical - contents) * hole_ratio)
    return total


def copy(source, root, bandwidth, *, parent_manifest=None, parent_id=None):
    disjoint(source, root)
    exe = rsync_binary()
    kind = "restore" if parent_manifest is not None else "copy"
    source_id = binding(source)
    initial = {"format": 1, "id": str(uuid.uuid4()), "source": source_id, "kind": kind,
               "parentJob": parent_id, "status": "planning", "createdAt": timestamp()}
    with locked(root, initial=initial) as lock_fd:
        job = read_job(root)
        if job["source"] != source_id or job["kind"] != kind or job["parentJob"] != parent_id:
            raise TransferError("source_identity_changed", "Use the original source, job and restore roots.")
        storage = {} if job["status"] == "planning" else None
        current = inventory(source, storage=storage)
        if parent_manifest is not None:
            compare(parent_manifest, current, "backup_changed")
        if job.get("manifestSha256"):
            manifest = read_manifest(root, job)
            compare(manifest, current, "source_changed")
        else:
            manifest = current
            if len(encoded(manifest)) > MAX_MANIFEST_BYTES:
                raise TransferError("inventory_limit", "The inventory exceeds the supported 64 MiB limit.")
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
            if shutil.disk_usage(root).free < bytes_needed(manifest, storage, sparse_allocation_ratio(root / "scratch")):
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
        compare(manifest, inventory(root / "data", durable=True), "destination_mismatch")
        if binding(source) != source_id or binding(root) != job["jobRoot"]:
            raise TransferError("job_identity_changed", "The source or destination changed during verification.")
        metrics["attempts"] = attempt
        job.update(status="verified", verifiedAt=timestamp(), lastAttempt={**metrics,
                   "seconds": round(time.monotonic() - started, 3), "resumed": resumed})
        save(root / "job.json", job)
        return summary(job, manifest)


def summary(job, manifest, reused=False):
    return {"status": "verified", "scope": "folder_contents", "contentVerified": [
                "relative_names", "complete_inventory", "regular_file_byte_lengths", "regular_file_sha256"],
            "metadataVerified": [
                "entry_types", "relative_links", "hard_links", "posix_modes", "mtime_seconds"],
            "metadataOutsideScope": ["owners", "groups", "acls", "extended_attributes", "creation_times",
                                     "sparse_allocation_layout", "encryption_at_rest", "whole_system_recovery"],
            "kind": job["kind"], "jobId": job["id"], "entries": len(manifest),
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
    except (TransferError, OSError, ValueError, KeyError, TypeError, RecursionError, AttributeError) as exc:
        print(json.dumps(error_report(exc), ensure_ascii=True), file=sys.stderr)
        sys.exit(1)
