#!/usr/bin/env python3
"""Generate a sparse 100 GB POSIX test tree and independently audit a recovered tree."""
import argparse
import hashlib
import json
import os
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
    expected = {"directories": names, "links": {"relative-link": "small/0000"}, "files": files}
    with proof.open("x") as out:
        json.dump(expected, out, sort_keys=True, ensure_ascii=True)
    return {"entries": len(files)+len(names)+1, "logicalBytes": target+sum(
        info["size"] for name, info in files.items() if name != "sparse.bin"),
        "allocatedBytes": sum((root / name).stat().st_blocks * 512 for name, info in files.items()
                              if "hardlink_to" not in info)}


def verify(root, proof):
    expected = json.loads(proof.read_text())
    actual = {}
    for directory, dirs, files in os.walk(root, followlinks=False, onerror=lambda exc: (_ for _ in ()).throw(exc)):
        for name in dirs + files:
            p = Path(directory) / name
            actual[str(p.relative_to(root))] = p
    promised = set(expected["files"]) | set(expected["directories"]) | set(expected["links"])
    if promised != set(actual):
        raise ValueError(f"Inventory differs: missing={len(promised-set(actual))}, extra={len(set(actual)-promised)}")
    for name in expected["directories"]:
        if not stat.S_ISDIR(actual[name].lstat().st_mode):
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("sparse100", "audit"))
    parser.add_argument("tree", type=Path)
    parser.add_argument("proof", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps((create if args.action == "sparse100" else verify)(args.tree, args.proof)))
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
