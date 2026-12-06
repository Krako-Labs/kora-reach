import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../src/ui/live-screen.js", import.meta.url), "utf8")
  .replace(/^import .*;\n/m, "");
const flush = () => new Promise(resolve => setImmediate(resolve));
const frame = data => ({ content: [{ type: "image", data }] });

async function harness() {
  const handlers = new Map();
  const timers = new Map();
  const pending = [];
  const doc = { visibilityState: "visible", getElementById: id => elements[id], addEventListener: (name, fn) => handlers.set(name, fn) };
  let timerId = 0;
  const elements = Object.fromEntries(["toggle", "status", "screen", "empty"].map(id => [id, {
    style: {}, textContent: "", src: "",
    addEventListener(name, fn) { handlers.set(`${id}:${name}`, fn); },
    removeAttribute(name) { delete this[name]; },
  }]));
  class App {
    connect() { return Promise.resolve(); }
    callServerTool() { return new Promise((resolve, reject) => pending.push({ resolve, reject })); }
  }
  vm.runInNewContext(source, {
    App, document: doc,
    window: { addEventListener: (name, fn) => handlers.set(name, fn) },
    setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  await flush();
  return {
    elements, pending, timers,
    click: () => handlers.get("toggle:click")(),
    hide: () => handlers.get("pagehide")(),
    visibility(state, notify = true) { doc.visibilityState = state; if (notify) handlers.get("visibilitychange")?.(); },
    tick() { const [id, fn] = [...timers.entries()][0]; timers.delete(id); fn(); },
    hidden() { assert.ok(!elements.screen.src); assert.notEqual(elements.screen.style.display, "block"); },
  };
}

test("stop clears the rendered frame and cancels its timer", async () => {
  const h = await harness(); h.click(); h.pending[0].resolve(frame("FIRST")); await flush();
  assert.match(h.elements.screen.src, /FIRST$/);
  assert.equal(h.timers.size, 1);
  h.click(); h.hidden(); assert.equal(h.timers.size, 0);
  assert.equal(h.elements.status.textContent, "Stopped");
});

test("a late successful frame cannot render after stop", async () => {
  const h = await harness(); h.click(); h.click();
  h.pending[0].resolve(frame("LATE")); await flush(); h.hidden();
  assert.equal(h.timers.size, 0); assert.equal(h.elements.status.textContent, "Stopped");
});

test("a late success after stop/start is discarded, with only one inflight request", async () => {
  const h = await harness(); h.click(); h.click(); h.click();
  assert.equal(h.pending.length, 1);
  h.pending[0].resolve(frame("STALE")); await flush(); h.hidden();
  assert.equal(h.timers.size, 1); h.tick(); assert.equal(h.pending.length, 2);
  h.pending[1].resolve(frame("FRESH")); await flush();
  assert.match(h.elements.screen.src, /FRESH$/); assert.match(h.elements.status.textContent, /Live/);
});

test("a late rejection cannot stop a restarted viewer", async () => {
  const h = await harness(); h.click(); h.click(); h.click();
  h.pending[0].reject(new Error("stale")); await flush();
  assert.equal(h.elements.toggle.textContent, "Stop viewing"); assert.equal(h.timers.size, 1);
  h.tick(); h.pending[1].resolve(frame("FRESH")); await flush();
  assert.match(h.elements.screen.src, /FRESH$/);
});

test("pagehide clears the frame and ignores a pending reply", async () => {
  const h = await harness(); h.click(); h.pending[0].resolve(frame("FIRST")); await flush();
  h.tick(); h.hide(); h.hidden(); h.pending[1].resolve(frame("LATE")); await flush();
  h.hidden(); assert.equal(h.timers.size, 0);
});

test("current-session error clears the visible frame and stops polling", async () => {
  const h = await harness(); h.click(); h.pending[0].resolve(frame("FIRST")); await flush();
  h.tick(); h.pending[1].reject(new Error("current failure")); await flush(); h.hidden();
  assert.equal(h.timers.size, 0); assert.match(h.elements.status.textContent, /Viewer error: current failure/);
});

test("backgrounding clears the last frame and rejects an in-flight reply", async () => {
  const h = await harness(); h.click(); h.pending[0].resolve(frame("FIRST")); await flush();
  h.tick(); h.visibility("hidden"); h.hidden();
  h.pending[1].resolve(frame("LATE")); await flush(); h.hidden();
  assert.equal(h.timers.size, 0);
  assert.equal(h.elements.toggle.textContent, "Start viewing");
});

test("hidden viewer cannot start and foregrounding does not auto-resume", async () => {
  const h = await harness(); h.visibility("hidden"); h.click();
  assert.equal(h.pending.length, 0);
  h.visibility("visible"); assert.equal(h.pending.length, 0);
  h.click(); assert.equal(h.pending.length, 1);
  h.pending[0].resolve(frame("FRESH")); await flush();
  assert.match(h.elements.screen.src, /FRESH$/);
});

test("hidden state at response time blocks display even before visibility event", async () => {
  const h = await harness(); h.click(); h.visibility("hidden", false);
  h.pending[0].resolve(frame("LATE")); await flush(); h.hidden();
  assert.equal(h.timers.size, 0);
});

test("hidden state at poll time stops without another capture", async () => {
  const h = await harness(); h.click(); h.pending[0].resolve(frame("FIRST")); await flush();
  h.visibility("hidden", false); h.tick(); h.hidden();
  assert.equal(h.pending.length, 1); assert.equal(h.timers.size, 0);
});
