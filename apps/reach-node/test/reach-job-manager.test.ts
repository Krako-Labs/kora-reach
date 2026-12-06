import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import { createServices } from "../src/mcp-server.js";
import { ReachJobManager } from "../src/reach-job-manager.js";
import { ReachStateWriterReservationError } from "../src/reach-durability.js";

const cleanup: string[] = [];
const managers: ReachJobManager[] = [];

afterEach(async () => {
  publicationHooks.beforeOpen = undefined;
  publicationHooks.beforeRead = undefined;
  publicationHooks.beforeSnapshot = undefined;
  publicationHooks.beforePersist = undefined;
  for (const manager of managers.splice(0)) {
    for (const job of manager.list()) if (job.status === "running") await manager.stop(job.id).catch(() => undefined);
    await manager.close();
  }
  vi.useRealTimers();
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "krako-reach-test-"));
  cleanup.push(root);
  const state = path.join(root, ".state");
  const config = loadConfig({
    MCP_AUTH_TOKEN: "test-token",
    MCP_DEFAULT_CWD: root,
    KRAKO_REACH_STATE_DIR: state,
  }, root);
  const services = createServices(config);
  const jobs = await ReachJobManager.open(config, services.processManager, services.fileService);
  managers.push(jobs);
  return { root, state, services, jobs, config };
}

async function waitForCompletion(jobs: ReachJobManager, id: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = await jobs.get(id);
    if (job.status !== "running") return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Job did not finish");
}

describe("ReachJobManager", () => {
  it("runs a job, retains output, and discovers a generated artifact", async () => {
    const { root, state, services, jobs } = await fixture();
    try {
      const job = await jobs.start("printf 'reach-ready\\n'; printf '# Result\\n' > result.md", root);
      const completed = await waitForCompletion(jobs, job.id);

      expect(completed.status).toBe("succeeded");
      expect(completed.output).toContain("reach-ready");
      await expect.poll(async () => (await jobs.get(job.id)).artifactDiscovery?.state).toBe("available");
      expect((await jobs.get(job.id)).artifacts).toEqual([
        expect.objectContaining({ name: "result.md", relativePath: "result.md", mediaType: "text/markdown" }),
      ]);
      expect(await readFile(path.join(root, "result.md"), "utf8")).toBe("# Result\n");

      const persisted = JSON.parse(await readFile(path.join(state, "jobs.json"), "utf8"));
      expect(persisted.jobs[0]).toMatchObject({ id: job.id, status: "succeeded" });
    } finally {
      await services.processManager.shutdown();
    }
  });

  it("discovers and revisions an artifact while the job is still running", async () => {
    const { root, services, jobs } = await fixture();
    try {
      await writeFile(path.join(root, "unchanged.txt"), "baseline");
      const started = await jobs.start(
        "printf '<h1>first</h1>' > live.html; sleep 2; printf '<h1>second</h1>' > live.html; sleep 2",
        root,
      );
      let first;
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const current = await jobs.get(started.id);
        if (current.status === "running" && current.artifacts[0]) {
          first = current.artifacts[0];
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!first) throw new Error("Live artifact was not discovered");
      expect(first).toMatchObject({
        name: "live.html",
        kind: "web",
        previewMode: "html",
      });
      expect(first).not.toHaveProperty("absolutePath");
      expect((await jobs.get(started.id)).artifacts.some((artifact) => artifact.name === "unchanged.txt")).toBe(false);

      let revised;
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const current = await jobs.get(started.id);
        const artifact = current.artifacts[0];
        if (current.status === "running" && artifact && artifact.revision !== first.revision) {
          revised = artifact;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!revised) throw new Error("Live artifact revision was not observed");
      expect(revised).toMatchObject({ id: first.id });
      expect(revised.revision).not.toBe(first.revision);
      await waitForCompletion(jobs, started.id);
    } finally {
      await services.processManager.shutdown();
    }
  });

  it("marks an unfinished persisted job as interrupted after restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "krako-reach-restore-"));
    cleanup.push(root);
    const state = path.join(root, ".state");
    const id = "3a4e2e22-07fc-4d7d-9734-6791ea1ea014";
    await writeFile(path.join(root, "placeholder.txt"), "ready");
    await mkdir(path.join(state, "logs"), { recursive: true });
    await writeFile(path.join(state, "jobs.json"), JSON.stringify({ version: 1, jobs: [{
      id,
      sessionId: "5af8de16-d693-4f0d-9294-518e81b6032c",
      command: "sleep 30",
      cwd: root,
      status: "running",
      startedAt: new Date().toISOString(),
      artifacts: [],
    }] }));
    const config = loadConfig({
      MCP_AUTH_TOKEN: "test-token",
      MCP_DEFAULT_CWD: root,
      KRAKO_REACH_STATE_DIR: state,
    }, root);
    const services = createServices(config);
    try {
      const restored = await ReachJobManager.open(config, services.processManager, services.fileService);
      managers.push(restored);
      expect((await restored.get(id)).status).toBe("interrupted");
    } finally {
      await services.processManager.shutdown();
    }
  });
});

const publicationHooks = vi.hoisted(() => ({
  beforeOpen: undefined as undefined | ((target: string) => Promise<void>),
  beforeRead: undefined as undefined | ((target: string) => Promise<void>),
  beforeSnapshot: undefined as undefined | ((target: string) => Promise<void>),
  beforePersist: undefined as undefined | ((target: string) => Promise<void>),
}));

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await publicationHooks.beforeOpen?.(String(args[0]));
      const handle = await actual.open(...args);
      if (publicationHooks.beforeRead) {
        const read = handle.read;
        handle.read = (async (...readArgs: unknown[]) => {
          await publicationHooks.beforeRead?.(String(args[0]));
          return Reflect.apply(read, handle, readArgs);
        }) as typeof handle.read;
      }
      return handle;
    },
  };
});

// Intercept the worker boundary, not the manager's in-process filesystem.
vi.mock("../src/task-access-isolation.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/task-access-isolation.js")>();
  return {
    ...actual,
    inspectIsolatedArtifactSnapshot: async (...args: Parameters<typeof actual.inspectIsolatedArtifactSnapshot>) => {
      await publicationHooks.beforeSnapshot?.(args[2].path);
      return actual.inspectIsolatedArtifactSnapshot(...args);
    },
  };
});

vi.mock("../src/reach-durability.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/reach-durability.js")>();
  return {
    ...actual,
    atomicJson: async (target: string, value: unknown) => {
      await publicationHooks.beforePersist?.(target);
      return actual.atomicJson(target, value);
    },
  };
});

function barrier() {
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return { reached, release, wait: async () => { entered(); await released; } };
}

// A persisted runner receipt exercises the actual restore/reconcile/scan path.
// No child is launched; only the manager's interval and named I/O are controlled.
async function publicationFixture(marked = true) {
  // Reuse the preflight fixture's bounded disposable-state allocation policy.
  // Never relocate a production state or retry a same-state owner or assertion.
  for (let attempt = 0; attempt < 3; attempt++) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-job-publication-")));
    cleanup.push(root);
    const state = path.join(root, ".state");
    const id = randomUUID();
    const runId = randomUUID();
    const directory = path.join(state, "runs", id);
    await mkdir(directory, { recursive: true });
    await mkdir(path.join(state, "logs"));
    await writeFile(path.join(state, "logs", id + ".log"), "reach-ready\n");
    await writeFile(path.join(state, "jobs.json"), JSON.stringify({ version: 2, jobs: [{
      id, runId, controlKey: "a".repeat(64), command: "fixture receipt", cwd: root,
      status: "running", recovery: "attached", startedAt: new Date().toISOString(),
      artifacts: [], baseline: [],
      ...(marked ? { baselineComplete: true, artifactDiscovery: { state: "pending" } } : {}),
    }] }));
    const config = loadConfig({
      MCP_AUTH_TOKEN: "test-token", MCP_DEFAULT_CWD: root, KRAKO_REACH_STATE_DIR: state,
    }, root);
    const services = createServices(config);
    let jobs: ReachJobManager;
    try {
      jobs = await ReachJobManager.open(config, services.processManager, services.fileService);
    } catch (error) {
      await services.processManager.shutdown();
      await rm(root, { recursive: true, force: true });
      if (attempt < 2 && error instanceof ReachStateWriterReservationError &&
          (error.ownerKind === "unidentified" || error.ownerKind === "foreign_listener")) continue;
      throw error;
    }
    managers.push(jobs);
    expect(jobs.list()[0]).toMatchObject({ id, status: "interrupted", recovery: "unverified" });
    const complete = async (status: "succeeded" | "failed" | "stopped") => {
      await writeFile(path.join(root, "result.md"), "# Result\n");
      await writeFile(path.join(directory, "result.json"), JSON.stringify({
        jobId: id, runId, status, endedAt: new Date().toISOString(),
        exitCode: status === "succeeded" ? 0 : status === "failed" ? 1 : null,
        signal: status === "stopped" ? "SIGTERM" : null,
      }));
    };
    return { root, state, id, jobs, complete };
  }
  throw new Error("Disposable publication fixture could not reserve a writer port");
}

describe("ReachJobManager terminal publication", () => {
  it.each(["succeeded", "failed", "stopped"] as const)(
    "publishes %s with pending discovery while preserving a prior get snapshot",
    async status => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const { root, state, id, jobs, complete } = await publicationFixture();
      const logRead = barrier();
      const artifactScan = barrier();
      let reading: ReturnType<ReachJobManager["get"]> | undefined;
      try {
        publicationHooks.beforeOpen = target => target === path.join(state, "logs", id + ".log")
          ? logRead.wait() : Promise.resolve();
        reading = jobs.get(id);
        await logRead.reached; // get already passed its original operations wait.
        publicationHooks.beforeSnapshot = target => target === root
          ? artifactScan.wait() : Promise.resolve();
        await complete(status);
        await vi.advanceTimersByTimeAsync(250);
        await artifactScan.reached;
        const listed = jobs.list()[0]!;
        logRead.release();
        const observed = await reading;
        expect({
          get: { status: observed.status, artifacts: observed.artifacts },
          list: { status: listed.status, artifacts: listed.artifacts, discovery: listed.artifactDiscovery?.state },
        }).toEqual({
          get: { status: "interrupted", artifacts: [] },
          list: { status, artifacts: [], discovery: "pending" },
        });
        expect(observed.output).toBe("reach-ready\n");
        const pending = JSON.parse(await readFile(path.join(state, "jobs.json"), "utf8")).jobs[0];
        expect(pending).toMatchObject({ status, recovery: "terminal", artifacts: [], artifactDiscovery: { state: "pending" } });
        artifactScan.release();
        await expect.poll(async () => (await jobs.get(id)).artifactDiscovery?.state).toBe("available");
        const completed = await jobs.get(id);
        expect(completed).toMatchObject({
          status, recovery: "terminal", artifactDiscovery: { state: "available" },
          artifacts: [expect.objectContaining({ name: "result.md" })],
        });
        const persisted = JSON.parse(await readFile(path.join(state, "jobs.json"), "utf8"));
        expect(persisted.jobs[0]).toMatchObject({
          status, artifacts: [expect.objectContaining({ name: "result.md" })],
        });
      } finally {
        logRead.release();
        artifactScan.release();
        await reading;
      }
    },
  );


  it("keeps the observed state with its log when the same run finishes during log reading", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { state, id, jobs, complete } = await publicationFixture();
    const logRead = barrier();
    let reading: ReturnType<ReachJobManager["get"]> | undefined;
    try {
      const logPath = path.join(state, "logs", id + ".log");
      publicationHooks.beforeRead = target => target === logPath
        ? logRead.wait() : Promise.resolve();
      reading = jobs.get(id);
      await logRead.reached; // stat captured the earlier log length.
      await writeFile(logPath, "reach-ready\nfinal-output\n");
      await complete("succeeded");
      await vi.advanceTimersByTimeAsync(250);
      expect(await jobs.goalOutcome(id)).toMatchObject({ status: "succeeded", recovery: "terminal" });
      logRead.release();
      const observed = await reading;
      expect(observed).toMatchObject({
        status: "interrupted", recovery: "unverified", artifacts: [], output: "reach-ready\n",
      });
      await expect.poll(async () => (await jobs.get(id)).artifactDiscovery?.state).toBe("available");
      expect(await jobs.get(id)).toMatchObject({
        status: "succeeded", recovery: "terminal", output: "reach-ready\nfinal-output\n",
        artifacts: [expect.objectContaining({ name: "result.md" })],
      });
    } finally {
      logRead.release();
      await reading;
    }
  });

  it.each(["observation", "persistence"] as const)(
    "does not publish a terminal result when its %s commit fails, then reconciles again", async failure => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { state, id, jobs, complete } = await publicationFixture();
    const stateCommit = barrier();
    try {
      const failCommit = async () => {
        await stateCommit.wait();
        throw new Error("fixture durable write refused");
      };
      if (failure === "observation") {
        publicationHooks.beforeOpen = target => target === path.join(state, "lifecycle.jsonl")
          ? failCommit() : Promise.resolve();
      } else {
        publicationHooks.beforePersist = target => target === path.join(state, "jobs.json")
          ? failCommit() : Promise.resolve();
      }
      await complete("succeeded");
      await vi.advanceTimersByTimeAsync(250);
      await stateCommit.reached;
      const beforeCommit = jobs.list()[0]!;
      stateCommit.release();
      const afterFailure = await jobs.get(id);
      const stored = JSON.parse(await readFile(path.join(state, "jobs.json"), "utf8")).jobs[0];
      expect([beforeCommit.status, afterFailure.status, stored.status])
        .toEqual(["interrupted", "interrupted", "interrupted"]);
      expect([beforeCommit.artifacts, afterFailure.artifacts, stored.artifacts]).toEqual([[], [], []]);
      publicationHooks.beforePersist = undefined;
      publicationHooks.beforeOpen = undefined;
      await vi.advanceTimersByTimeAsync(250);
      await expect.poll(async () => (await jobs.get(id)).artifactDiscovery?.state).toBe("available");
      expect(await jobs.get(id)).toMatchObject({
        status: "succeeded", recovery: "terminal",
        artifacts: [expect.objectContaining({ name: "result.md" })],
      });
    } finally {
      stateCommit.release();
      publicationHooks.beforePersist = undefined;
      publicationHooks.beforeOpen = undefined;
    }
  });

  it("keeps terminal discovery pending on failed artifact persistence", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { root, state, id, jobs, complete } = await publicationFixture();
    const scan = barrier();
    const persist = barrier();
    try {
      publicationHooks.beforeSnapshot = target => target === root ? scan.wait() : Promise.resolve();
      await complete("succeeded");
      await vi.advanceTimersByTimeAsync(250);
      await scan.reached;
      expect(jobs.list()[0]).toMatchObject({ status: "succeeded", artifacts: [], artifactDiscovery: { state: "pending" } });
      publicationHooks.beforePersist = async target => {
        if (target !== path.join(state, "jobs.json")) return;
        await persist.wait();
        throw new Error("fixture artifact state write refused");
      };
      scan.release();
      await persist.reached;
      expect(jobs.list()[0]).toMatchObject({ artifacts: [], artifactDiscovery: { state: "pending" } });
      persist.release();
      expect(await jobs.get(id)).toMatchObject({ artifacts: [], artifactDiscovery: { state: "pending" } });
      const stored = JSON.parse(await readFile(path.join(state, "jobs.json"), "utf8")).jobs[0];
      expect(stored).toMatchObject({ status: "succeeded", artifacts: [], artifactDiscovery: { state: "pending" } });
      publicationHooks.beforePersist = undefined;
      publicationHooks.beforeSnapshot = undefined;
      // Reconcile pending discovery only; the command itself is never launched.
      await vi.advanceTimersByTimeAsync(1250);
      await expect.poll(async () => (await jobs.get(id)).artifactDiscovery?.state).toBe("available");
      expect(await jobs.get(id)).toMatchObject({ status: "succeeded", artifacts: [expect.objectContaining({ name: "result.md" })] });
    } finally {
      scan.release();
      persist.release();
      publicationHooks.beforePersist = undefined;
      publicationHooks.beforeSnapshot = undefined;
    }
  });

  it("does not promote an unmarked legacy baseline to completed discovery", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { id, jobs, complete } = await publicationFixture(false);
    await complete("succeeded");
    await vi.advanceTimersByTimeAsync(250);
    expect(await jobs.get(id)).toMatchObject({
      status: "succeeded", recovery: "terminal", artifacts: [],
      artifactDiscovery: { state: "unavailable", reason: "baseline_incomplete" },
    });
  });

});
