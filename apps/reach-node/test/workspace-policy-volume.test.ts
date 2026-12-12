import { mkdtemp, mkdir, rm, writeFile, readFile, realpath, stat, rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const adapter = vi.hoisted(() => ({
  mountPoint: "", uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", identifier: "disk9876s1", available: true,
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: (file: string, args: string[], options: unknown) => {
    if (file === "/bin/df") return "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk9876s1 100 1 99 1% /test\n";
    if (file === "/usr/sbin/diskutil") {
      if (!adapter.available) throw Error("Isolated volume metadata unavailable.");
      const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      return "<plist><dict><key>DeviceIdentifier</key><string>" + adapter.identifier +
        "</string><key>MountPoint</key><string>" + escape(adapter.mountPoint) +
        "</string><key>VolumeUUID</key><string>" + adapter.uuid + "</string></dict></plist>";
    }
    return actual.execFileSync(file, args, options as never);
  } };
});
import { captureRootIdentity, inspectRootIdentity, volumeIdentity, policyRevision, policyHistoryDirectory } from "../src/workspace-policy-storage.js";
import { manageWorkspacePolicy } from "../src/workspace-policy-management.js";

const temporary: string[] = [];
beforeEach(() => { Object.assign(adapter, { mountPoint: "", uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", identifier: "disk9876s1", available: true }); });
afterEach(async () => { for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  // This directory is owned by the test, on the same real filesystem as the repo.
  // Only the native metadata subprocess adapter is replaced; stat/inodes are real.
  const root = await mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)), ".volume-identity-")); temporary.push(root);
  adapter.mountPoint = await realpath(root);
  return root;
}

describe.skipIf(process.platform !== "darwin")("macOS volume identity boundary with isolated native metadata adapter", () => {
  it("rejects a different volume UUID even when actual device and inode are unchanged", async () => {
    const root = await fixture(), recorded = captureRootIdentity(root, true), before = await stat(root, { bigint: true });
    expect(inspectRootIdentity(recorded)).toBe("ready");
    adapter.uuid = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
    expect(inspectRootIdentity(recorded)).toBe("identity_changed");
    const after = await stat(root, { bigint: true });
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
    adapter.uuid = recorded.volumeId!;
    expect(inspectRootIdentity({ ...recorded, device: "0" })).toBe("ready");
  });

  it("refuses unavailable metadata and a mismatched device or mount proof", async () => {
    const root = await fixture(), recorded = captureRootIdentity(root, true);
    adapter.available = false; expect(inspectRootIdentity(recorded)).toBe("unverified");
    adapter.available = true; adapter.identifier = "disk1234s1";
    expect(volumeIdentity(root)).toBeNull();
    adapter.identifier = "disk9876s1"; adapter.mountPoint = "/dev";
    expect((await stat("/dev")).dev).not.toBe((await stat(root)).dev);
    expect(volumeIdentity(root)).toBeNull();
  });

  it("does not confuse a replacement directory with a stable volume", async () => {
    const root = await fixture(), child = path.join(root, "project"); await mkdir(child);
    const recorded = captureRootIdentity(child, true);
    await rename(child, child + "-old"); await mkdir(child);
    expect(inspectRootIdentity(recorded)).toBe("identity_changed");
  });

  it("leaves policy bytes and history untouched when external volume identity cannot be proven", async context => {
    const root = await fixture();
    // This native-specific check is useful on the canonical /Volumes worktree.
    // A normal internal-volume checkout still exercises the negative probe above.
    if (!(await realpath(root)).startsWith("/Volumes/")) context.skip();
    const first = path.join(root, "first"), second = path.join(root, "second"), state = path.join(root, "state");
    await mkdir(first); await mkdir(second); await mkdir(state, { mode: 0o700 });
    const file = path.join(state, "policy.json"), raw = JSON.stringify({ version: 2, mode: "restricted", roots: [first], allowExecution: true });
    await writeFile(file, raw, { mode: 0o600 });
    adapter.available = false;
    await expect(manageWorkspacePolicy({ action: "grant", policyFile: file, approvePath: second, expectedRevision: policyRevision(raw) }))
      .rejects.toThrow("Stable external volume identity is unavailable");
    expect(await readFile(file, "utf8")).toBe(raw);
    await expect(stat(policyHistoryDirectory(file))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
