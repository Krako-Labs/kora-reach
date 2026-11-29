#!/usr/bin/env python3
"""Generate a sparse 100 GB POSIX test tree and independently audit a recovered tree."""
import argparse
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
import stat
import sys


def hash_stream(stream):
    h = hashlib.sha256()
    for chunk in iter(lambda: stream.read(4 * 1024 ** 2), b""):
        h.update(chunk)
    return h.hexdigest()


def create(root, proof):
    if os.path.lexists(root) or os.path.lexists(proof):
        raise ValueError("Use a new fixture directory and proof file.")
    if root.resolve() == proof.resolve() or root.resolve() in proof.resolve().parents:
        raise ValueError("Keep the independent proof outside the fixture.")
    root.mkdir(mode=0o700)
    names = ["한글", "한글/empty", "small"]
    for name in names:
        (root / name).mkdir()
    files = {}
    def write(name, content):
        with (root / name).open("xb") as stream:
            stream.write(content)
        files[name] = {"sha256": hashlib.sha256(content).hexdigest(), "size": len(content)}
    for i in range(512):
        write(f"small/{i:04d}", hashlib.sha256(str(i).encode()).digest())
    write("한글/allocated.bin", hashlib.shake_256(b"allocated fixture").digest(64 * 1024 ** 2))
    hard = "linked"
    os.link(root / "small/0000", root / hard)
    files[hard] = dict(files["small/0000"], hardlink_to="small/0000")
    os.symlink("small/0000", root / "relative-link")
    target = 100_000_000_000 - sum(f["size"] for f in files.values())
    block = 4 * 1024 ** 2
    extents = [(0, hashlib.shake_256(b"start").digest(block)),
               ((target // 2 // block) * block, hashlib.shake_256(b"middle").digest(block)),
               (target - block, hashlib.shake_256(b"end").digest(block))]
    hole = bytes(block)
    h = hashlib.sha256()
    logical = 0
    with (root / "sparse.bin").open("xb") as stream:
        for offset, data in extents:
            while logical < offset:
                n = min(offset - logical, block)
                h.update(hole if n == block else hole[:n])
                logical += n
            stream.seek(offset)
            stream.write(data)
            h.update(data)
            logical += len(data)
    files["sparse.bin"] = {"size": target, "sha256": h.hexdigest()}
    fixed_time = 1_700_000_000
    for name in files:
        os.chmod(root / name, 0o640)
        os.utime(root / name, (fixed_time, fixed_time))
        files[name].update(mode=0o640, mtime=fixed_time)
    directory_metadata = {}
    for name in names:
        os.chmod(root / name, 0o750)
        os.utime(root / name, (fixed_time, fixed_time))
        directory_metadata[name] = {"mode": 0o750, "mtime": fixed_time}
    expected = {"directories": names, "directoryMetadata": directory_metadata, "links": {"relative-link": "small/0000"}, "files": files}
    with proof.open("x") as out:
        json.dump(expected, out, sort_keys=True, ensure_ascii=True)
    return {"entries": len(files)+len(names)+1, "logicalBytes": target+sum(
        info["size"] for name, info in files.items() if name != "sparse.bin"),
        "allocatedBytes": sum((root / name).stat().st_blocks * 512 for name, info in files.items()
                              if "hardlink_to" not in info)}


def physical10(root, proof):
    if os.path.lexists(root) or os.path.lexists(proof) or root.resolve() in proof.resolve().parents:
        raise ValueError("Use a new data directory and a separate, new proof file.")
    root.mkdir(mode=0o700)
    (root / "한글").mkdir()
    sizes = [("000-base.bin", 512_000_000), ("한글/자료.bin", 9_487_987_200)]
    sizes.extend((f"한글/item-{i:03}.txt", 100) for i in range(128))
    expected = {"files": {}, "directories": ["한글"], "links": {}}
    block = 4 * 1024**2
    for name, size in sizes:
        h = hashlib.sha256()
        with (root / name).open("xb") as out:
            for offset in range(0, size, block):
                data = hashlib.shake_256(f"{name}/{offset}".encode()).digest(min(block, size - offset))
                out.write(data)
                h.update(data)
        expected["files"][name] = {"sha256": h.hexdigest(), "size": size}
    with proof.open("x") as out:
        json.dump(expected, out, ensure_ascii=True)
    return {"entries": 131, "logicalBytes": sum(size for _, size in sizes),
            "allocatedBytes": sum((root / name).stat().st_blocks * 512 for name, _ in sizes)}


def verify(root, proof):
    expected = json.loads(proof.read_text())
    actual = {}
    def fail(exc):
        raise exc
    for directory, dirs, files in os.walk(root, followlinks=False, onerror=fail):
        for name in dirs + files:
            p = Path(directory) / name
            actual[str(p.relative_to(root))] = p
    promised = set(expected["files"]) | set(expected["directories"]) | set(expected["links"])
    if promised != set(actual):
        raise ValueError(f"Inventory differs: missing={len(promised-set(actual))}, extra={len(set(actual)-promised)}")
    for name in expected["directories"]:
        info = actual[name].lstat()
        metadata = expected.get("directoryMetadata", {}).get(name)
        if not stat.S_ISDIR(info.st_mode) or (metadata and (
                stat.S_IMODE(info.st_mode) != metadata["mode"] or info.st_mtime_ns // 10**9 != metadata["mtime"])):
            raise ValueError(f"Directory mismatch: {name}")
    for name, link in expected["links"].items():
        if os.readlink(actual[name]) != link:
            raise ValueError(f"Link mismatch: {name}")
    for name, info in expected["files"].items():
        p = actual[name]
        s = p.lstat()
        if not stat.S_ISREG(s.st_mode) or s.st_size != info["size"]:
            raise ValueError(f"File size or type mismatch: {name}")
        with p.open("rb") as stream:
            if hash_stream(stream) != info["sha256"]:
                raise ValueError(f"Digest mismatch: {name}")
        if info.get("hardlink_to") and not os.path.samefile(p, actual[info["hardlink_to"]]):
            raise ValueError(f"Hard link mismatch: {name}")
        if "mode" in info and stat.S_IMODE(s.st_mode) != info["mode"]:
            raise ValueError(f"Mode mismatch: {name}")
        if "mtime" in info and s.st_mtime_ns // 10 ** 9 != info["mtime"]:
            raise ValueError(f"Time mismatch: {name}")
    return {"verifiedEntries": len(actual), "files": len(expected["files"]),
            "logicalBytes": sum(info["size"] for info in expected["files"].values()), "mismatches": 0,
            "allocatedBytes": sum(actual[name].stat().st_blocks * 512 for name, info in expected["files"].items()
                                  if "hardlink_to" not in info)}


def audit_ext4(image, proof):
    # Test-only reader for deterministic fixture names. debugfs opens the filesystem read-only.
    expected = json.loads(proof.read_text())
    wanted = set(expected["files"]) | set(expected["directories"]) | set(expected["links"])
    if any(any(ord(c) < 32 or c in '"\\' for c in name) for name in wanted):
        raise ValueError("Unsupported synthetic fixture name.")
    def debug(command):
        return subprocess.check_output(["debugfs", "-R", command, str(image)], stderr=subprocess.DEVNULL, text=True)
    records = {}
    for directory in ["", *expected["directories"]]:
        for line in debug(f'ls -p "/{directory}"').splitlines():
            parts = line.split("/")
            if len(parts) < 7:
                continue
            inode, mode, name, size = parts[1], parts[2], parts[5], parts[6]
            key = f"{directory}/{name}" if directory else name
            if name in (".", "..") or (key == "lost+found" and key not in wanted):
                continue
            records[key] = {"inode": int(inode), "mode": int(mode, 8), "size": int(size or 0)}
    if set(records) != wanted:
        raise ValueError("Independent filesystem image inventory differs.")
    verified_bytes = 0
    for name, entry in expected["files"].items():
        actual = records[name]
        if not stat.S_ISREG(actual["mode"]) or actual["size"] != entry["size"]:
            raise ValueError("Independent filesystem file type or size mismatch.")
        if "hardlink_to" in entry and actual["inode"] != records[entry["hardlink_to"]]["inode"]:
            raise ValueError("Independent filesystem hard link mismatch.")
        if "mode" in entry and stat.S_IMODE(actual["mode"]) != entry["mode"]:
            raise ValueError("Independent filesystem mode mismatch.")
        if "mtime" in entry:
            times = re.search(r"mtime: 0x([0-9a-f]+)", debug(f'stat "/{name}"'))
            if not times or int(times[1], 16) != entry["mtime"]:
                raise ValueError("Independent filesystem mtime mismatch.")
        h = hashlib.sha256()
        length = 0
        with subprocess.Popen(["debugfs", "-R", f'cat "/{name}"', str(image)],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as reader:
            for block in iter(lambda: reader.stdout.read(4 * 1024**2), b""):
                length += len(block)
                h.update(block)
            if reader.wait() or h.hexdigest() != entry["sha256"] or length != entry["size"]:
                raise ValueError("Independent filesystem content mismatch.")
        verified_bytes += length
    for name, target in expected["links"].items():
        if not stat.S_ISLNK(records[name]["mode"]) or f'Fast link dest: "{target}"' not in debug(f'stat "/{name}"'):
            raise ValueError("Independent filesystem symbolic link mismatch.")
    for name in expected["directories"]:
        if not stat.S_ISDIR(records[name]["mode"]):
            raise ValueError("Independent filesystem directory type mismatch.")
        md = expected.get("directoryMetadata", {}).get(name)
        if md:
            times = re.search(r"mtime: 0x([0-9a-f]+)", debug(f'stat "/{name}"'))
            if stat.S_IMODE(records[name]["mode"]) != md["mode"] or not times or int(times[1], 16) != md["mtime"]:
                raise ValueError("Independent filesystem directory metadata mismatch.")
    return {"verifiedEntries": len(records), "files": len(expected["files"]), "logicalBytes": verified_bytes,
            "imageAllocatedBytes": image.stat().st_blocks * 512, "mismatches": 0}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("physical10", "sparse100", "audit", "audit-ext4"))
    parser.add_argument("tree", type=Path)
    parser.add_argument("proof", type=Path)
    args = parser.parse_args()
    try:
        actions = {"physical10": physical10, "sparse100": create, "audit": verify, "audit-ext4": audit_ext4}
        print(json.dumps(actions[args.action](args.tree, args.proof)))
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
