import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";

// Value: protects=history verifies a newly committed document after parsing;
// fails_when=the short title deadline starts before document readiness;
// why_new=ordinary fixture documents finish parsing before the deadline;
// seam=none; no_claim=the separate hosted-CI BFCache or Chrome root cause.
describe.skipIf(process.platform !== "darwin")("history document readiness", () => {
  it("waits within its navigation budget for parsing before observing a reloaded title", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "reach-history-readiness-"));
    const browser = new PlaywrightBrowserAdapter(path.join(root, "profile"));
    let owned: Browser | undefined, chromePid: number | undefined;
    let phase = "setup", documentRequests = 0;
    const started = performance.now();
    const events: Array<{ phase: string; event: string; atMs: number }> = [];
    const record = (event: string) => events.push({ phase, event, atMs: performance.now() - started });
    const server = http.createServer((request, response) => {
      if (request.url !== "/slow") { response.writeHead(204).end(); return; }
      documentRequests++;
      response.setHeader("content-type", "text/html");
      response.setHeader("cache-control", "no-store");
      response.end(`<!doctype html><title>Parsing</title><script>
        const started = performance.now();
        while (performance.now() - started < 3000) {}
        document.title = "Parsed document";
      </script><button aria-label="Ready">Ready</button>`);
    });
    const connect = chromium.connectOverCDP.bind(chromium);
    const connection = vi.spyOn(chromium, "connectOverCDP").mockImplementation(async (...args) => {
      const connected = await connect(...args); owned = connected; return connected;
    });
    let evidence: Record<string, unknown> | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw Error("No owned fixture listener");
      const url = "http://127.0.0.1:" + address.port + "/slow";
      await browser.start(); connection.mockRestore(); chromePid = browser.managedPid();
      if (!owned) throw Error("No owned Chrome connection");
      const page = owned.contexts()[0]!.pages()[0]!;
      page.on("framenavigated", frame => { if (frame === page.mainFrame()) record("commit"); });
      page.on("domcontentloaded", () => record("domcontentloaded"));
      const tabId = (await browser.listTabs())[0]!.id;
      await browser.navigate(tabId, url);
      phase = "reload";
      let result, failure: unknown;
      record("history_call");
      try { result = await browser.history(tabId, "reload"); }
      catch (error) { failure = error; }
      record(failure ? "history_failed" : "history_returned");
      // A read-only diagnostic completes after a failure; it never repeats reload.
      if (failure) await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => undefined);
      const error = failure as { code?: string; details?: { tab?: { code?: string } } } | undefined;
      evidence = {
        source: "isolated actual Chrome delayed document", documentRequests, events,
        result, failure: error ? { code: error.code, tabCode: error.details?.tab?.code } : null,
        productionBrowserTouched: false,
      };
      expect(failure).toBeUndefined();
      expect(result).toMatchObject({ id: tabId, title: "Parsed document", url });
      expect(documentRequests).toBe(2);
      const reloadEvents = events.filter(event => event.phase === "reload").map(event => event.event);
      expect(reloadEvents.indexOf("commit")).toBeLessThan(reloadEvents.indexOf("domcontentloaded"));
      expect(reloadEvents.indexOf("domcontentloaded")).toBeLessThan(reloadEvents.indexOf("history_returned"));
    } finally {
      connection.mockRestore();
      await browser.stop(true);
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      let alive = false;
      if (chromePid) { try { process.kill(chromePid, 0); alive = true; } catch {} }
      const directory = process.env.KORA_HISTORY_QA_DIR;
      if (directory && evidence) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(path.join(directory, "history-readiness.json"),
          JSON.stringify({ ...evidence, cleanup: { ownedChromePid: chromePid, alive, profileRemoved: true } }, null, 2) + "\n",
          { mode: 0o600, flag: "wx" });
      }
      expect(alive).toBe(false);
    }
  }, 30_000);
});
