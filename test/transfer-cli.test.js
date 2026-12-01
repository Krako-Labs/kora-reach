import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
const rsync = spawnSync("rsync", ["--version"], { encoding: "utf8" });
const skip = process.platform === "win32" || python.status !== 0 || !/rsync\s+version [3-9]\./.test(rsync.stdout ?? "")
  ? "This transfer test requires POSIX, Python 3 and rsync 3." : false;

async function waitFor(check, message, limit = 10000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw Error(message);
}

test("packaged kora stops an active copy when only its CLI PID is terminated", { skip, timeout: 35000 }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "reach-transfer-cli-"));
  const job = path.join(tmp, "backup"), source = path.join(tmp, "source");
  const launcher = path.join(tmp, "bin"), pidFile = path.join(tmp, "worker.pid");
  let child, workerPid;
  try {
    // Exercise the real installed tarball and both real rsync processes.
    const built = await exec("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp], { cwd: root });
    const archive = path.join(tmp, JSON.parse(built.stdout)[0].filename);
    await exec("tar", ["-xzf", archive, "-C", tmp]);
    const cli = [path.join(tmp, "package/bin/kora.js"), "transfer"];
    await mkdir(source);
    await mkdir(launcher);
    const bytes = randomBytes(8 * 1024 * 1024);
    await writeFile(path.join(source, "file"), bytes);
    // Record the worker PID for test cleanup, then replace this process with actual Python.
    await writeFile(path.join(launcher, "python3"), '#!/bin/sh\nprintf "%s\\n" "$$" > "$REACH_TEST_PID"\nexec "$REACH_TEST_PYTHON" "$@"\n', { mode: 0o700 });
    const env = { ...process.env, PATH: launcher + ":" + process.env.PATH,
      REACH_TEST_PID: pidFile, REACH_TEST_PYTHON: python.stdout.trim() };
    child = spawn(process.execPath, [...cli, "copy", source, job, "--bwlimit", "512"], { env, stdio: "ignore" });
    const exit = once(child, "exit");
    await waitFor(async () => {
      assert.equal(child.exitCode, null, "CLI unexpectedly exited before the transfer started");
      const folder = path.join(job, "scratch");
      for (const name of await readdir(folder).catch(() => [])) {
        if ((await stat(path.join(folder, name)).catch(() => null))?.size > 262144) return true;
      }
      return false;
    }, "No active transfer observed");
    workerPid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isSafeInteger(workerPid) && workerPid > 1);
    const first = JSON.parse(await readFile(path.join(job, "job.json"), "utf8"));
    child.kill("SIGTERM");
    assert.notEqual((await exit)[0], 0);
    await waitFor(async () => {
      try { process.kill(workerPid, 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }, "The CLI exited but its transfer worker kept running", 3000);
    workerPid = undefined;
    const result = await exec(process.execPath, [...cli, "copy", source, job]);
    const resumed = JSON.parse(result.stdout);
    assert.equal(resumed.jobId, first.id);
    assert.equal(resumed.lastAttempt.resumed, true);
    assert.ok(resumed.lastAttempt.matchedBytes > 0);
    assert.deepEqual(await readFile(path.join(job, "data/file")), bytes);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (workerPid) {
      try { process.kill(workerPid, "SIGTERM"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
