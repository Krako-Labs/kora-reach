import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileService } from "../src/file-service.js";
import { loadConfig } from "../src/config.js";
import { WorkspacePolicy } from "../src/workspace-policy.js";
import { deliverStagedFile } from "../src/staged-delivery.js";

let root: string, workspace: string, files: FileService;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-delivery-test-")));
  workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const policyFile = path.join(root, "policy.json");
  await writeFile(policyFile, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: false }));
  files = new FileService({ defaultCwd: workspace, maxChunkBytes: 4096, maxEditFileBytes: 4096, maxOutputBytes: 4096,
    policy: new WorkspacePolicy(loadConfig({ KRAKO_REACH_POLICY_FILE: policyFile,
      KRAKO_REACH_STATE_DIR: path.join(root, "state"), MCP_DEFAULT_CWD: workspace, MCP_AUTH_TOKEN: "staging-test" }, root)) });
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("checks the caller's current scope, then publishes once and verifies duplicate deliveries", async () => {
  const receipt = await files.stageNewFile("결과\n", "utf8");
  const name = path.basename(String(receipt.path));
  const digest = String(receipt.sha256);
  const deliver = (target: string) => deliverStagedFile(files, name, target, digest, 4096);
  await expect(deliver(path.join(root, "outside.txt"))).rejects.toThrow();
  const result = await Promise.all([deliver("final.txt"), deliver("final.txt")]);
  expect(result.map(it => it.existing).sort()).toEqual([false, true]);
  expect(result.every(it => it.verified && it.sha256 === digest)).toBe(true);
  expect(await readFile(path.join(workspace, "final.txt"), "utf8")).toBe("결과\n");
  expect((await readdir(workspace)).sort()).toEqual(["final.txt", name].sort());
});

it("retains a conflicting destination and refuses changed staged content", async () => {
  const receipt = await files.stageNewFile("first", "utf8");
  const name = path.basename(String(receipt.path));
  const target = path.join(workspace, "result.txt");
  await writeFile(target, "later");
  await expect(deliverStagedFile(files, name, target, String(receipt.sha256), 4096)).rejects.toThrow(/differs/);
  expect(await readFile(target, "utf8")).toBe("later");
  await writeFile(String(receipt.path), "edited");
  await expect(deliverStagedFile(files, name, "new.txt", String(receipt.sha256), 4096)).rejects.toThrow(/differs/);
  expect(await readdir(workspace)).not.toContain("new.txt");
});

it("stages and verifies an empty file through an approved nested destination directory", async () => {
  await mkdir(path.join(workspace, "nested"));
  const receipt = await files.stageNewFile("", "base64");
  const output = await deliverStagedFile(files, path.basename(String(receipt.path)), "nested/empty.bin", String(receipt.sha256), 4096);
  expect(output).toMatchObject({ status: "delivered", bytes: 0, verified: true, existing: false });
  expect((await readFile(path.join(workspace, "nested/empty.bin"))).length).toBe(0);
  expect(await readdir(path.join(workspace, "nested"))).toEqual(["empty.bin"]);
});
