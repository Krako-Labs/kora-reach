import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";
import { loadConfig } from "../src/config.js";
import { createServices } from "../src/mcp-server.js";
import { startHttpServer } from "../src/http-server.js";

// Value: protects=one unavailable tab cannot hide healthy tabs over MCP;
// fails_when=tab titles use unguarded Promise.all; why_new=existing recovery tests reject the whole read once;
// seam=none; no_claim=mock CDP pages do not prove real renderer recovery.
class FixturePage extends EventEmitter {
  closed = false;
  title = vi.fn<() => Promise<string>>().mockResolvedValue("Healthy");
  url() { return "https://fixture.invalid/" + this.index; }
  isClosed() { return this.closed; }
  mainFrame() { return this; }
  constructor(readonly index: number) { super(); }
}
class FixtureBrowser extends EventEmitter {
  connected = true;
  context = Object.assign(new EventEmitter(), { pages: () => this.pages.filter(page => !page.closed) });
  contexts() { return [this.context]; }
  isConnected() { return this.connected; }
  async close() { this.connected = false; this.emit("disconnected"); }
  constructor(readonly pages: FixturePage[]) { super(); }
}
const owned: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of owned.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
async function fixture(pages: FixturePage[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-tab-isolation-"));
  owned.push(() => rm(root, { recursive: true, force: true }));
  const fake = new FixtureBrowser(pages);
  vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(fake as unknown as Browser);
  const browser = new PlaywrightBrowserAdapter(path.join(root, "profile"), 12345);
  const token = randomUUID();
  const config = loadConfig({
    KRAKO_REACH_PROFILE: "desktop", MCP_AUTH_TOKEN: token, MCP_DEFAULT_CWD: root,
    KRAKO_REACH_STATE_DIR: path.join(root, "state"), KRAKO_REACH_CONSOLE_ENABLED: "false",
  }, root);
  config.port = 0;
  const services = createServices(config);
  services.browser = browser;
  const node = await startHttpServer(config, services);
  owned.push(() => node.close());
  const client = new Client({ name: "tab-isolation-fixture", version: "1" });
  owned.push(() => client.close());
  const address = node.httpServer.address();
  if (!address || typeof address === "string") throw Error("No owned fixture port");
  await client.connect(new StreamableHTTPClientTransport(
    new URL("http://127.0.0.1:" + address.port + "/mcp"),
    { requestInit: { headers: { Authorization: "Bearer " + token } } },
  ));
  return { browser, client, fake };
}

describe("tab enumeration isolation", () => {
  it("returns 15 healthy tabs and an explicit unavailable row when one of 16 titles rejects", async () => {
    const pages = Array.from({ length: 16 }, (_, i) => new FixturePage(i));
    pages[7]!.title.mockRejectedValue(Error("page.title: Target crashed"));
    const { client } = await fixture(pages);
    const result = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      complete: false, connected: true, trackedTabs: 16,
      unavailable: [{ id: "tab-8", code: "TAB_CRASHED", origin: "https://fixture.invalid" }],
    });
    const body = result.structuredContent as { tabs: Array<{ id: string; title: string }> };
    expect(body.tabs).toHaveLength(15);
    expect(body.tabs.map(tab => tab.id)).not.toContain("tab-8");
    expect(body.tabs.every(tab => tab.title === "Healthy")).toBe(true);
  });
  it("keeps the existing tabs array and reports a complete healthy or empty observation", async () => {
    const pages = [new FixturePage(0)];
    const { browser, client } = await fixture(pages);
    const first = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(first.structuredContent).toMatchObject({
      tabs: [{ id: "tab-1", title: "Healthy", url: "https://fixture.invalid/0", origin: "https://fixture.invalid" }],
      complete: true, connected: true, unavailable: [], trackedTabs: 1,
    });
    expect(await browser.status()).toMatchObject({ tabs: 1, tabCountKind: "tracked" });
    pages[0]!.closed = true; pages[0]!.emit("close");
    const empty = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(empty.structuredContent).toMatchObject({ tabs: [], complete: true, unavailable: [], trackedTabs: 0 });
  });

  it("bounds and coalesces concurrent and repeated pending title reads", async () => {
    const pages = [new FixturePage(0), new FixturePage(1)];
    let settleTitle!: (title: string) => void;
    pages[1]!.title.mockImplementation(() => new Promise(resolve => { settleTitle = resolve; }));
    const { client } = await fixture(pages);
    const started = performance.now();
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      client.callTool({ name: "browser_list_tabs", arguments: {} })));
    for (const result of results) expect(result.structuredContent).toMatchObject({
      tabs: [{ id: "tab-1" }], complete: false,
      unavailable: [{ id: "tab-2", code: "TAB_TITLE_TIMEOUT" }],
    });
    // gstack-timing-ok: verifies the real 1500 ms observation deadline with scheduling headroom.
    expect(performance.now() - started).toBeLessThan(4000);
    expect(pages[1]!.title).toHaveBeenCalledTimes(1);
    const repeatStarted = performance.now();
    const repeated = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    // gstack-timing-ok: cached timeout must return without starting a second 1500 ms deadline.
    expect(performance.now() - repeatStarted).toBeLessThan(750);
    expect(repeated.structuredContent).toMatchObject({ complete: false, unavailable: [{ code: "TAB_TITLE_TIMEOUT" }] });
    expect(pages[1]!.title).toHaveBeenCalledTimes(1);
    pages[1]!.title.mockResolvedValue("Recovered");
    pages[1]!.emit("framenavigated", pages[1]);
    const changing = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(changing.structuredContent).toMatchObject({ complete: false, unavailable: [{ id: "tab-2", code: "TAB_CHANGED" }] });
    expect(pages[1]!.title).toHaveBeenCalledTimes(1);
    settleTitle("Obsolete");
    const recovered = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(recovered.structuredContent).toMatchObject({ complete: true, tabs: [{ title: "Healthy" }, { title: "Recovered" }] });
    expect(pages[1]!.title).toHaveBeenCalledTimes(2);
  }, 10_000);

  it("retains a close during enumeration as unavailable and removes it from the next snapshot", async () => {
    const pages = [new FixturePage(0), new FixturePage(1)];
    pages[1]!.title.mockImplementation(async () => {
      pages[1]!.closed = true; pages[1]!.emit("close"); return "Stale";
    });
    const { client } = await fixture(pages);
    const result = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(result.structuredContent).toMatchObject({ complete: false, unavailable: [{ id: "tab-2", code: "TAB_CLOSED" }] });
    const next = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(next.structuredContent).toMatchObject({ complete: true, trackedTabs: 1, unavailable: [] });
  });

  it("does not report a complete list or usable rows after browser disconnect", async () => {
    const pages = [new FixturePage(0), new FixturePage(1)];
    const { client, fake } = await fixture(pages);
    pages[1]!.title.mockImplementation(async () => { await fake.close(); return "Stale"; });
    const result = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(result.structuredContent).toMatchObject({ complete: false, connected: false, tabs: [], trackedTabs: 2 });
    const body = result.structuredContent as { unavailable: Array<{ code: string }> };
    expect(body.unavailable).toHaveLength(2);
    expect(body.unavailable.every(tab => tab.code === "BROWSER_DISCONNECTED")).toBe(true);
  });

  it("exposes fixed failure codes without exception secrets and bounds direct tab reads", async () => {
    const pages = [new FixturePage(0), new FixturePage(1)];
    pages[1]!.title.mockRejectedValue(Error("unknown renderer failure https://private.invalid/?token=do-not-expose"));
    vi.spyOn(pages[1]!, "url").mockReturnValue("https://fixture.invalid/1?opaque=do-not-expose#private");
    const { client, browser } = await fixture(pages);
    const result = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(result.structuredContent).toMatchObject({
      complete: false, unavailable: [{ id: "tab-2", code: "TAB_OBSERVATION_FAILED", url: "https://fixture.invalid/1" }],
    });
    expect(JSON.stringify(result)).not.toContain("do-not-expose");
    expect(JSON.stringify(result)).not.toContain("unknown renderer");
    await expect(browser.listTabs()).rejects.toMatchObject({ code: "BROWSER_TABS_INCOMPLETE" });
    const direct = await client.callTool({ name: "browser_get_tab", arguments: { tabId: "tab-2" } });
    expect(direct.isError).toBe(true);
    expect(direct.structuredContent).toMatchObject({ errorDetails: { code: "TAB_UNAVAILABLE" } });
    expect(JSON.stringify(direct)).not.toContain("do-not-expose");
    const healthy = await client.callTool({ name: "browser_get_tab", arguments: { tabId: "tab-1" } });
    expect(healthy.structuredContent).toMatchObject({ id: "tab-1", title: "Healthy" });
  });

  it("keeps all failed tabs explicit instead of returning a successful empty browser", async () => {
    const pages = [new FixturePage(0), new FixturePage(1)];
    for (const page of pages) page.title.mockRejectedValue(Error("page.title: Target crashed"));
    const { client } = await fixture(pages);
    const result = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(result.structuredContent).toMatchObject({ complete: false, connected: true, tabs: [], trackedTabs: 2 });
    expect((result.structuredContent as { unavailable: unknown[] }).unavailable).toHaveLength(2);
  });

  it("continues an independent verified target but refuses uniqueness when an unavailable tab may match", async () => {
    const pages = [new FixturePage(0), new FixturePage(1)];
    pages[1]!.title.mockRejectedValue(Error("page.title: Target crashed"));
    vi.spyOn(pages[1]!, "url").mockReturnValue("https://unrelated.invalid/1");
    const { client, browser } = await fixture(pages);
    const snapshot = vi.spyOn(browser, "snapshot").mockResolvedValue({
      tabId: "tab-1", generation: 1, origin: "https://fixture.invalid", truncated: false,
      elements: [{ ref: "e1", role: "button", name: "Owner", tag: "BUTTON" },
        { ref: "e2", role: "button", name: "Ready", tag: "BUTTON" }],
    });
    const input = vi.spyOn(browser, "act");
    const args = { target: { session: "managed", bundle: "com.google.Chrome", title: "Healthy",
      origin: "https://fixture.invalid", accountControl: "Owner" }, controlName: "Ready" };
    expect((await client.callTool({ name: "control_observe", arguments: args })).structuredContent)
      .toMatchObject({ verified: true, route: "cdp" });
    snapshot.mockClear();
    vi.spyOn(pages[1]!, "url").mockReturnValue("https://fixture.invalid/1");
    expect((await client.callTool({ name: "control_observe", arguments: args })).structuredContent)
      .toMatchObject({ verified: false, status: "browser_tabs_incomplete" });
    expect(snapshot).not.toHaveBeenCalled();
    expect(input).not.toHaveBeenCalled();
  });

  it("does not combine a pre-navigation title with the new document URL", async () => {
    const page = new FixturePage(0);
    const { client } = await fixture([page]);
    page.title.mockImplementationOnce(async () => {
      vi.spyOn(page, "url").mockReturnValue("https://fixture.invalid/new-document");
      page.emit("framenavigated", page);
      return "Old document title";
    });
    const result = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(result.structuredContent).toMatchObject({
      complete: false, tabs: [], unavailable: [{ id: "tab-1", code: "TAB_CHANGED" }],
    });
    expect((result.structuredContent as { unavailable: unknown[] }).unavailable)
      .toEqual([{ id: "tab-1", code: "TAB_CHANGED" }]);
    page.title.mockResolvedValue("Current document");
    const next = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(next.structuredContent).toMatchObject({
      complete: true, tabs: [{ title: "Current document", url: "https://fixture.invalid/new-document" }],
    });
  });

  it.each(["navigate", "close", "crash"] as const)("rechecks completed rows when another title is slower: %s", async change => {
    const pages = [new FixturePage(0), new FixturePage(1)];
    pages[1]!.title.mockImplementation(async () => {
      // Advance one event-loop turn so the first row has already completed.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (change === "navigate") {
        pages[0]!.url = () => "https://changed.invalid/current";
        pages[0]!.emit("framenavigated", pages[0]);
      } else if (change === "close") {
        pages[0]!.closed = true; pages[0]!.emit("close");
      } else pages[0]!.emit("crash");
      return "Still healthy";
    });
    const { client } = await fixture(pages);
    const result = await client.callTool({ name: "browser_list_tabs", arguments: {} });
    expect(result.structuredContent).toMatchObject({
      complete: false, tabs: [{ id: "tab-2", title: "Still healthy" }],
      unavailable: [{ id: "tab-1", code: change === "navigate" ? "TAB_CHANGED" : change === "close" ? "TAB_CLOSED" : "TAB_CRASHED" }],
    });
    expect((result.structuredContent as { tabs: unknown[] }).tabs).toHaveLength(1);
    expect((result.structuredContent as { unavailable: unknown[] }).unavailable).toEqual([
      { id: "tab-1", code: change === "navigate" ? "TAB_CHANGED" : change === "close" ? "TAB_CLOSED" : "TAB_CRASHED" },
    ]);
  });

});
