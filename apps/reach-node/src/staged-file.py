"""Publish bounded bytes through directory descriptors inherited from the Reach Node."""
import errno
import hashlib
import json
import os
import re
import secrets
import stat
import sys


class Rejected(Exception):
    pass


def identity(st):
    return [str(st.st_dev), str(st.st_ino)]


def validate_name(name):
    if not isinstance(name, str) or name in ("", ".", "..") or "/" in name or "\0" in name:
        raise Rejected("Invalid file name.")
    return name


def checked_read(directory, name, limit, digest):
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        initial = os.fstat(fd)
        if not stat.S_ISREG(initial.st_mode) or initial.st_size > limit:
            raise Rejected("Expected a bounded regular file.")
        data = stream.read(initial.st_size + 1)
        entry = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if identity(initial) != identity(entry) or initial.st_size != len(data) or hashlib.sha256(data).hexdigest() != digest:
            raise Rejected("Content differs from the staging receipt. Delivery remains pending.")
        return data, identity(entry)


def run():
    if not all(fn in os.supports_dir_fd for fn in (os.open, os.stat, os.link, os.unlink)):
        raise Rejected("This Python 3 installation lacks POSIX directory descriptor support.")
    line = sys.stdin.buffer.readline(8193)
    if not line.endswith(b"\n") or len(line) > 8192:
        raise Rejected("Invalid staging request.")
    info = json.loads(line)
    target = validate_name(info["name"])
    limit, digest = info["limit"], info["sha256"]
    if not isinstance(limit, int) or not 0 <= limit <= 2**53 - 1 or not re.fullmatch("[0-9a-f]{64}", digest):
        raise Rejected("Invalid staging limit or receipt.")
    directory = 3
    if not stat.S_ISDIR(os.fstat(directory).st_mode) or identity(os.fstat(directory)) != info["parent"]:
        raise Rejected("Destination directory changed.")
    source = info.get("source")
    if source is None:
        size = info["size"]
        if not isinstance(size, int) or not 0 <= size <= limit:
            raise Rejected("Staged content exceeds the configured limit.")
        data = sys.stdin.buffer.read(size + 1)
        if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
            raise Rejected("Staged content verification failed.")
    else:
        if not stat.S_ISDIR(os.fstat(4).st_mode) or identity(os.fstat(4)) != info["sourceParent"]:
            raise Rejected("Staging directory changed.")
        data, _ = checked_read(4, validate_name(source), limit, digest)

    temporary = ".kora-delivery-" + secrets.token_hex(16)
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    with os.fdopen(fd, "wb") as stream:
        owned = identity(os.fstat(fd))
        try:
            stream.write(data)
            stream.flush()
            os.fsync(fd)
            verified, temp_id = checked_read(directory, temporary, limit, digest)
            if temp_id != owned or verified != data:
                raise Rejected("Temporary output changed.")
            existing = False
            try:
                os.link(temporary, target, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            except FileExistsError:
                if source is None:
                    raise Rejected("Staging name is already in use.")
                existing = True
            _, final_id = checked_read(directory, target, limit, digest)
            if not existing and final_id != owned:
                raise Rejected("Published file identity changed.")
        finally:
            try:
                entry = os.stat(temporary, dir_fd=directory, follow_symlinks=False)
                if identity(entry) == owned:
                    os.unlink(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass
        os.fsync(directory)
    return {"identity": final_id, "bytes": len(data), "existing": existing}


if __name__ == "__main__":
    try:
        print(json.dumps(run()))
    except Rejected as problem:
        print(json.dumps({"error": str(problem)}))
    except OSError as problem:
        print(json.dumps({"error": "The staged-file operation failed.", "code": errno.errorcode.get(problem.errno, "EIO")}))
