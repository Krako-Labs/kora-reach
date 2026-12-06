import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test, expect } from "vitest";

const source = readFileSync(new URL("../src/console/owner-browser.js", import.meta.url), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  const ids = ["message", "frame", "text", "job", "tab", "session", "key", "login-form", "login", "target", "logout",
    "viewer", "site", "begin", "send", "refresh", "check", "finish", "stop", "recover", "reattach"];
  const elements = new Map(ids.map(id => [id, {
    id, value: "", hidden: ["target", "viewer", "logout", "recover", "reattach"].includes(id), disabled: false,
    textContent: "", src: undefined, dataset: {}, handlers: {}, onclick: undefined,
    addEventListener(name, handler) { this.handlers[name] = handler; },
    removeAttribute(name) { this[name] = undefined; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; },
  }]));
  const buttons = ["logout", "begin", "send", "refresh", "check", "finish", "stop", "recover", "reattach"].map(id => elements.get(id));
  const events = {}, windowEvents = {}, calls = [];
  const document = {
    visibilityState: "visible",
    getElementById: id => elements.get(id),
    querySelectorAll: selector => selector === "button" ? buttons : [],
    addEventListener: (name, handler) => { events[name] = handler; },
  };
  const fetch = (url, options) => new Promise((resolve, reject) => {
    calls.push({ endpoint: url.split("/").at(-1), options, answered: false,
      reply(body, status = 200) {
        this.answered = true;
        resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
      }, reject });
  });
  vm.runInNewContext(source, { document, window: { addEventListener: (name, handler) => { windowEvents[name] = handler; } },
    location: { search: "" }, URLSearchParams, fetch, console, Promise, Error, Number }, { filename: "owner-browser.js" });
  const element = id => elements.get(id);
  const click = id => element(id).onclick?.({ clientX: 20, clientY: 20 });
  const next = name => {
    const call = calls.find(item => item.endpoint === name && !item.answered);
    expect(call, `pending ${name} request`).toBeDefined();
    return call;
  };
  const hideThenShow = () => {
    document.visibilityState = "hidden"; events.visibilitychange();
    document.visibilityState = "visible"; events.visibilitychange();
  };
  async function login(state = { state: "agent_control" }) {
    element("key").value = "fixture-owner-key";
    element("login-form").handlers.submit({ preventDefault() {} });
    next("session").reply({ csrf: "fixture-csrf" }); await flush();
    next("state").reply(state); await flush();
    element("job").value = "fixture-job"; element("tab").value = "tab-1"; element("session").value = "managed";
  }
  async function begin() {
    click("begin");
    next("begin").reply({ id: "fixture-handoff", jobId: "fixture-job", origin: "https://login.example", expiresAt: 1_800_000_000_000 });
    await flush();
    next("frame").reply({ frameId: "fixture-frame", data: "synthetic-private-frame", width: 800, height: 600 });
    await flush();
    expect(element("frame").src).toContain("synthetic-private-frame");
  }
  function input() { element("text").value = "synthetic-input"; click("send"); }
  async function confirmStop() {
    next("revoke").reply({ state: "blocked" }); await flush();
    next("state").reply({ state: "blocked", id: "fixture-handoff", jobId: "fixture-job" }); await flush();
  }
  return { element, click, next, calls, login, begin, input, hideThenShow, confirmStop, document, windowEvents };
}

test("Stop stays usable during an input and its late success cannot request another frame", async () => {
  const h = harness(); await h.login(); await h.begin();
  h.input();
  expect(h.element("stop").disabled).toBe(false);
  expect(h.element("logout").disabled).toBe(false);
  h.click("stop");
  expect(h.element("frame").src).toBeUndefined();
  expect(h.element("text").value).toBe("");
  await h.confirmStop();
  h.next("input").reply({ accepted: true }); await flush();
  expect(h.calls.filter(call => call.endpoint === "frame")).toHaveLength(1);
  expect(h.calls.filter(call => call.endpoint === "input")).toHaveLength(1);
  expect(h.element("frame").src).toBeUndefined();
  expect(h.element("viewer").hidden).toBe(true);
});

test("Logout clears private pixels while input is pending and suppresses its follow-up refresh", async () => {
  const h = harness(); await h.login(); await h.begin(); h.input(); h.click("logout");
  h.next("logout").reply({ loggedOut: true }); await flush();
  h.next("input").reply({ accepted: true }); await flush();
  expect(h.calls.filter(call => call.endpoint === "frame")).toHaveLength(1);
  expect(h.element("frame").src).toBeUndefined();
  expect(h.element("login").hidden).toBe(false);
  expect(h.element("viewer").hidden).toBe(true);
});

test("Returning to a hidden tab does not let pending input restart private viewing", async () => {
  const h = harness(); await h.login(); await h.begin(); h.input(); h.hideThenShow();
  h.next("input").reply({ accepted: true }); await flush();
  expect(h.calls.filter(call => call.endpoint === "frame")).toHaveLength(1);
  expect(h.element("frame").src).toBeUndefined();
});

test("A late begin reply cannot open or capture the private view after Logout", async () => {
  const h = harness(); await h.login(); h.click("begin"); h.click("logout");
  h.next("logout").reply({ loggedOut: true }); await flush();
  h.next("begin").reply({ id: "fixture-handoff", origin: "https://login.example" }); await flush();
  expect(h.calls.filter(call => call.endpoint === "frame")).toHaveLength(0);
  expect(h.element("viewer").hidden).toBe(true);
  expect(h.element("login").hidden).toBe(false);
});

test("A pending begin does not resume viewing after a hide/show transition", async () => {
  const h = harness(); await h.login(); h.click("begin"); h.hideThenShow();
  h.next("begin").reply({ id: "fixture-handoff", origin: "https://login.example" }); await flush();
  expect(h.calls.filter(call => call.endpoint === "frame")).toHaveLength(0);
  expect(h.element("viewer").hidden).toBe(true);
});

test("A late reattach reply cannot restore the private viewer after Logout", async () => {
  const h = harness(); await h.login({ state: "owner_control", id: "fixture-handoff" });
  h.click("reattach"); h.click("logout");
  h.next("logout").reply({ loggedOut: true }); await flush();
  h.next("reattach").reply({ id: "fixture-handoff", origin: "https://login.example" }); await flush();
  expect(h.calls.filter(call => call.endpoint === "frame")).toHaveLength(0);
  expect(h.element("viewer").hidden).toBe(true);
});

test("A pending reattach cannot restore viewing after a hide/show transition", async () => {
  const h = harness(); await h.login({ state: "owner_control", id: "fixture-handoff" });
  h.click("reattach"); h.hideThenShow();
  h.next("reattach").reply({ id: "fixture-handoff", origin: "https://login.example" }); await flush();
  expect(h.calls.filter(call => call.endpoint === "frame")).toHaveLength(0);
  expect(h.element("viewer").hidden).toBe(true);
});

test("A frame already in flight is discarded when the owner stops viewing", async () => {
  const h = harness(); await h.login(); await h.begin(); h.click("refresh"); h.click("stop");
  await h.confirmStop();
  h.next("frame").reply({ frameId: "late-frame", data: "late-private-frame", width: 800, height: 600 }); await flush();
  expect(h.element("frame").src).toBeUndefined();
  expect(h.element("viewer").hidden).toBe(true);
});
