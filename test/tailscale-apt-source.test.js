import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../scripts/tailscale-apt-source.py", import.meta.url));

test("APT source creates matching files once and preserves conflicting sources or keys", {
  skip: process.platform !== "linux" && !process.env.KORA_TEST_UBUNTU_SOURCE_HELPER,
}, () => {
  const program = `
import importlib.util, os, sys, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location("helper", sys.argv[1])
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    apt, keys = root / "apt", root / "keys"
    sources = apt / "sources.list.d"
    sources.mkdir(parents=True)
    keys.mkdir()
    target, key = sources / "tailscale.list", keys / "tailscale-archive-keyring.gpg"
    helper.configure("focal", b"fixture", apt, keys)
    assert "signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg" in target.read_text()
    inode = target.stat().st_ino
    helper.configure("focal", b"fixture", apt, keys)
    assert target.stat().st_ino == inode
    try:
        helper.configure("noble", b"fixture", apt, keys)
    except ValueError:
        pass
    else:
        raise AssertionError("Conflicting source accepted")
    assert target.stat().st_ino == inode
    target.unlink()
    key.unlink()
    (sources / "alternate.sources").write_text("URIs: https://pkgs.tailscale.com/unstable/ubuntu")
    try:
        helper.configure("focal", b"fixture", apt, keys)
    except ValueError:
        pass
    else:
        raise AssertionError("Conflicting repo accepted")
    assert not target.exists() and not key.exists()
    (sources / "alternate.sources").unlink()
    key.symlink_to(root / "untouched")
    try:
        helper.configure("focal", b"fixture", apt, keys)
    except ValueError:
        pass
    else:
        raise AssertionError("Symbolic link accepted")
    assert key.is_symlink() and not (root / "untouched").exists() and not target.exists()
`;
  const result = spawnSync("python3", ["-I", "-B", "-c", program, helper], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

test("APT helper rejects an unpinned key before writing anything", {
  skip: process.platform !== "linux" && !process.env.KORA_TEST_UBUNTU_SOURCE_HELPER,
}, () => {
  const result = spawnSync("python3", ["-I", helper, "install", "focal"], {
    input: "fixture", encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 1);
});
