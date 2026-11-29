import { mkdtemp, mkdir, readFile, writeFile, rm, link } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, it, expect, vi } from "vitest";

const native = vi.hoisted(() => ({ selections: 0, locked: true, presses: 0, observes: 0, output: "", uncertain: false, dispatchLock: false }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal();
  const execFile = (...args) => actual.execFile(...args);
  execFile[Symbol.for("nodejs.util.promisify.custom")] = async (cmd, args, options) => {
    if (cmd === "/usr/bin/osascript" && !args.includes("discover")) native.selections++;
    const helper = cmd.includes("window-control") || args[0]?.includes("window-control");
    if (!helper) throw new Error("Unexpected subprocess in fixture");
    const mode = cmd.includes("window-control") ? args[0] : args[1];
    if (mode === "discover") throw new Error("Native window discovery unavailable in fixture");
    if (mode === "observe") {
      native.observes++;
      return { stdout: JSON.stringify(native.locked ? {status:"session_locked"} : {status:"observed",matched:1,pid:4242,accountMatched:true}) };
    }
    if (mode === "press") {
      if (native.dispatchLock) return {stdout:JSON.stringify({status:"session_locked"})};
      native.presses++;
      if (native.uncertain) throw new Error("Transport lost after possible dispatch");
      await writeFile(native.output,"verified");
      return {stdout:JSON.stringify({status:"dispatched"})};
    }
    throw new Error("Unexpected native mode " + mode);
  };
  return {...actual, execFile};
});
import { registerControlWorkflow } from "../src/control-workflow.js";
import { createServices } from "../src/mcp-server.js";
import { loadConfig } from "../src/config.js";

let root, config, services, handlers, resume, now;
const macTest = it.skipIf(process.platform !== "darwin");
const folder = id => path.join(root,"state","control-jobs",id);
const queued = id => path.join(root,"state","control-repair-queue",id);
const call = async (name,args) => (await handlers[name](args)).structuredContent;
function boot() {
  handlers={};
  resume=registerControlWorkflow({registerTool:(name,spec,fn)=>{handlers[name]=fn;}},config,services);
}
async function begin(extra={}, id=randomUUID()) {
  await call("control_begin",{jobId:id,plan:{
    startInBackground:true, allowFocus:false,onCodeDefect:"return_to_chat",captureDownload:false,
    target:{session:"existing",bundle:"org.example.QC",title:"QC"},
    button:"Export",verify:{kind:"file",path:native.output,containsText:"verified"}, ...extra
  }});
  return id;
}
beforeEach(async()=>{
  root=await mkdtemp(path.join(os.tmpdir(),"reach-session-wait-test-"));
  config=loadConfig({MCP_AUTH_TOKEN:"fixture",MCP_DEFAULT_CWD:root,KRAKO_REACH_STATE_DIR:path.join(root,"state")},root);
  services=createServices(config);
  Object.assign(native,{selections:0,locked:true,presses:0,observes:0,output:path.join(root,"result"),uncertain:false,dispatchLock:false});
  now=Date.now();
  vi.spyOn(Date,"now").mockImplementation(()=>now);
  boot();
});
afterEach(async()=>{
  await services.processManager.shutdown();
  await rm(root,{recursive:true,force:true});
  vi.restoreAllMocks();
});
macTest("persists a locked step across restart, throttles checks, then resumes once",async()=>{
  const id=await begin();
  await resume();
  expect(native.presses).toBe(0);
  expect(JSON.parse(await readFile(path.join(folder(id),"session-wait.json"),"utf8"))).toEqual({firstBlockedAt:now,nextAttemptAt:now+60000});
  await expect(readFile(queued(id))).resolves.toBeDefined();
  boot();
  const observed=native.observes;
  await resume();
  expect(native.observes).toBe(observed);
  native.locked=false; now+=60000;
  await resume();
  expect(await readFile(native.output,"utf8")).toBe("verified");
  expect(native.presses).toBe(1);
  expect(await call("control_status",{jobId:id})).toMatchObject({status:"verified"});
  await expect(readFile(queued(id))).rejects.toMatchObject({code:"ENOENT"});
  await expect(readFile(path.join(folder(id),"session-wait.json"))).rejects.toMatchObject({code:"ENOENT"});
  await resume();
  expect(native.presses).toBe(1);
});
macTest("expires after 24 hours without a native dispatch",async()=>{
  const id=await begin(); await resume();
  now+=24*60*60000;
  await resume();
  expect(await call("control_status",{jobId:id})).toMatchObject({status:"session_wait_expired"});
  expect(native.presses).toBe(0);
  await expect(readFile(queued(id))).rejects.toMatchObject({code:"ENOENT"});
});
macTest("never retries uncertain input and does not queue foreground-only work",async()=>{
  const foreground=await begin({startInBackground:false});
  await call("control_run",{jobId:foreground});
  await expect(readFile(queued(foreground))).rejects.toMatchObject({code:"ENOENT"});
  native.locked=false; native.uncertain=true;
  const id=await begin(); await resume();
  expect(native.presses).toBe(1);
  now+=60000; boot(); await resume();
  expect(native.presses).toBe(1);
  expect(await call("control_status",{jobId:id})).toMatchObject({status:"outcome_unverified"});
});
macTest("retains a lock detected at dispatch without reserving a completed effect",async()=>{
  native.locked=false; native.dispatchLock=true;
  const id=await begin(); await resume();
  expect(native.presses).toBe(0);
  await expect(readFile(path.join(folder(id),"effect"))).rejects.toMatchObject({code:"ENOENT"});
  native.dispatchLock=false;now+=60000;
  await resume();
  expect(native.presses).toBe(1);
});
macTest("a waiting locked job does not starve an independent ready job",async()=>{
  await begin();await resume();
  const other=path.join(root,"other");
  await writeFile(other,"verified");
  const id=await begin({verify:{kind:"file",path:other,containsText:"verified"}});
  await resume();
  await expect(readFile(queued(id))).rejects.toMatchObject({code:"ENOENT"});
  expect(native.presses).toBe(0);
});
macTest("successful repair keeps waiting for the original UI until unlock",async()=>{
  const id=await begin({startInBackground:false,onCodeDefect:"repair_once"});
  services.repairJobs={list:()=>[{id:"repair-fixture",status:"succeeded"}]};
  await writeFile(path.join(folder(id),"repair.json"),JSON.stringify({id:"repair-fixture"}));
  await mkdir(path.dirname(queued(id)),{recursive:true});
  await link(path.join(folder(id),"plan.json"),queued(id));
  await resume();
  await expect(readFile(queued(id))).resolves.toBeDefined();
  native.locked=false;now+=60000;
  boot();await resume();
  expect(native.presses).toBe(1);
  expect(await call("control_status",{jobId:id})).toMatchObject({status:"verified"});
});

macTest("keeps a directly observed DOM defect actionable while the native fallback is locked",async()=>{
  const tab={id:"fixture",title:"QC",origin:"https://example.org",url:"https://example.org"};
  services.existingChrome={
    listTabs:async()=>[tab],
    snapshot:async()=>({origin:tab.origin,truncated:false,elements:[]}),
  };
  const id=await begin({target:{session:"existing",bundle:"com.google.Chrome",title:"QC",origin:tab.origin},onCodeDefect:"repair_once"});
  await resume();
  expect(await call("control_status",{jobId:id})).toMatchObject({status:"web_control_missing",repair:{}});
  await expect(readFile(queued(id))).rejects.toMatchObject({code:"ENOENT"});
  expect(native.presses).toBe(0);
});

macTest("guarded downloads never select tabs, inspect AX, or press when CDP is missing", async()=>{
  native.locked=false;
  services.existingChrome={
    listTabs:async()=>[],
    captureDownload:async()=>{throw Error("unexpected download");},
  };
  const id=await begin({
    target:{session:"existing",bundle:"com.google.Chrome",title:"QC",origin:"https://example.org"},
    captureDownload:true,
  });
  const result=await call("control_run",{jobId:id});
  expect(result).toMatchObject({status:"capture_route_unavailable"});
  expect(native.observes).toBe(0);
  expect(native.presses).toBe(0);
  await expect(readFile(path.join(folder(id),"effect"))).rejects.toMatchObject({code:"ENOENT"});
});


macTest("a missing CDP download button stays eligible for repair without an AX action", async()=>{
  native.locked=false;
  const tab={id:"fixture",title:"QC",origin:"https://example.org",url:"https://example.org"};
  services.existingChrome={
    listTabs:async()=>[tab],
    snapshot:async()=>({origin:tab.origin,truncated:false,elements:[]}),
    captureDownload:async()=>{throw Error("unexpected download");},
  };
  const id=await begin({
    target:{session:"existing",bundle:"com.google.Chrome",title:"QC",origin:tab.origin},
    captureDownload:true,
    onCodeDefect:"repair_once",
  });
  const result=await call("control_run",{jobId:id});
  expect(result).toMatchObject({status:"web_control_missing"});
  expect(native.observes).toBe(0);
  expect(native.presses).toBe(0);
  await expect(readFile(path.join(folder(id),"effect"))).rejects.toMatchObject({code:"ENOENT"});
});

macTest("keeps scoped tab discovery available when the native window helper fails", async () => {
  const origin = "https://example.org";
  const tab = { id: "tab-1", title: "QC export", origin, url: origin };
  services.existingChrome = {
    listTabs: async () => [
      tab,
      { ...tab, origin: "https://other.example" },
      { ...tab, title: "Other task" },
    ],
  };
  const listManaged = vi.spyOn(services.browser, "listTabs").mockRejectedValue(new Error("disconnected"));
  const start = vi.spyOn(services.browser, "start");
  const result = await call("control_discover", {
    bundle: "com.google.Chrome", titleContains: "QC", origin,
  });
  expect(result).toMatchObject({
    windows: [],
    windowDiscovery: "native_window_discovery_unavailable",
    tabDiscovery: "native_browser_automation_unavailable",
    managed: "unavailable",
    attached: [{ title: tab.title, origin }],
  });
  expect(listManaged).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  expect(native.presses).toBe(0);
});

macTest("keeps the window discovery error for a target with no browser route", async () => {
  const listManaged = vi.spyOn(services.browser, "listTabs");
  const result = await handlers.control_discover({ bundle: "org.example.QC", titleContains: "QC" });
  expect(result.isError).toBe(true);
  expect(listManaged).not.toHaveBeenCalled();
});

const readTarget = { session: "existing", bundle: "com.google.Chrome", title: "QC", origin: "https://example.org", accountControl: "Account A" };
const readTab = { id: "read-tab", title: readTarget.title, origin: readTarget.origin, url: readTarget.origin };
const snapshot = (names = ["Status ready", "Account A"]) => ({
  tabId: readTab.id, generation: 1, origin: readTab.origin, truncated: false,
  elements: names.map((name, index) => ({ ref: String(index), name, role: "button", tag: "button" })),
});
const readControl = (target = readTarget) => call("control_observe", { target, controlName: "Status ready" });

macTest("recovers the original browser read after a transient failure in one request", async () => {
  const list = vi.fn().mockResolvedValue([readTab]);
  list.mockRejectedValueOnce(Object.assign(new Error("fixture link reset"), { code: "ECONNRESET" }));
  services.existingChrome = { listTabs: list, getTab: vi.fn().mockResolvedValue(readTab), snapshot: vi.fn().mockResolvedValue(snapshot()) };
  const managed = vi.spyOn(services.browser, "listTabs");
  expect(await readControl()).toMatchObject({ status: "verified", verified: true, route: "cdp", attempts: ["cdp_retry"] });
  expect(list).toHaveBeenCalledTimes(2);
  expect(managed).not.toHaveBeenCalled();
  expect(native.observes).toBe(0);
  expect(native.selections + native.presses).toBe(0);
});

macTest("remembers a scoped fallback after restart, checks it again and recovers CDP if it stops working", async () => {
  native.locked = false;
  const list = vi.fn().mockRejectedValue(Object.assign(new Error("fixture timeout"), { code: "ETIMEDOUT" }));
  const port = { listTabs: list, getTab: vi.fn().mockResolvedValue(readTab), snapshot: vi.fn().mockResolvedValue(snapshot()) };
  services.existingChrome = port;
  expect(await readControl()).toMatchObject({ verified: true, route: "ax", attempts: ["cdp_retry", "cdp_unavailable", "observed"] });
  expect(list).toHaveBeenCalledTimes(2);
  boot();
  expect(await readControl()).toMatchObject({ verified: true, route: "ax", attempts: ["last_verified_ax", "observed"] });
  expect(list).toHaveBeenCalledTimes(2);
  native.locked = true;
  list.mockResolvedValue([readTab]);
  expect(await readControl()).toMatchObject({ verified: true, route: "cdp", attempts: ["last_verified_ax", "session_locked"] });
  expect(list).toHaveBeenCalledTimes(3);
  expect(native.selections + native.presses).toBe(0);
});

macTest("does not retry permission denial, change browser profiles, or accept an unverified account", async () => {
  const list = vi.fn().mockRejectedValue(Object.assign(new Error("access denied"), { code: "EACCES" }));
  services.existingChrome = { listTabs: list, getTab: vi.fn().mockResolvedValue(readTab), snapshot: vi.fn().mockResolvedValue(snapshot(["Status ready", "Account B"])) };
  const managed = vi.spyOn(services.browser, "listTabs");
  expect(await readControl()).toMatchObject({ verified: false, status: "session_locked" });
  expect(list).toHaveBeenCalledTimes(1);
  list.mockResolvedValue([readTab]);
  const nativeCalls = native.observes;
  expect(await readControl()).toMatchObject({ verified: false, status: "account_unverified" });
  expect(native.observes).toBe(nativeCalls);
  expect(managed).not.toHaveBeenCalled();
  expect(native.selections + native.presses).toBe(0);
});

macTest("scoped tab discovery never enumerates another browser session", async () => {
  const list = vi.fn().mockResolvedValue([readTab]);
  services.existingChrome = { listTabs: list };
  const managed = vi.spyOn(services.browser, "listTabs").mockResolvedValue([readTab]);
  const discover = session => call("control_discover", { bundle: readTarget.bundle, origin: readTarget.origin, titleContains: readTarget.title, session });
  const existing = await discover("existing");
  expect(existing.attached).toEqual([{ title: readTab.title, origin: readTab.origin }]);
  expect(existing.managed).toBeUndefined();
  expect(managed).not.toHaveBeenCalled();
  const owned = await discover("managed");
  expect(owned.managed).toHaveLength(1);
  expect(owned.existingTabs).toBeUndefined();
  expect(owned.attached).toBeUndefined();
  expect(list).toHaveBeenCalledTimes(1);
});

macTest("rejects a same-origin tab that navigated during observation", async () => {
  services.existingChrome = {
    listTabs: async () => [readTab], snapshot: async () => snapshot(),
    getTab: async () => ({ ...readTab, title: "Other account page" }),
  };
  expect(await readControl()).toMatchObject({ verified: false, status: "target_changed" });
  expect(native.observes + native.selections + native.presses).toBe(0);
});
