import http, { type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as infra from "../src/goal-infra-recovery.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BrowserTabEnumerationError, observeBrowserTabs } from "../src/browser-tab-observation.js";
import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";
import { loadConfig } from "../src/config.js";
import { createServices } from "../src/mcp-server.js";
import { startHttpServer } from "../src/http-server.js";

const suite = process.platform === "darwin" ? describe : describe.skip;

suite.sequential("KR-GOAL-002 authorized browser sessions", () => {
  let root: string, state: string, origin: string, secondary: string, tab: string, endpoint: URL;
  let server: Server, sink: Server, chrome: PlaywrightBrowserAdapter, node: Awaited<ReturnType<typeof startHttpServer>>;
  let clients: Client[] = [], sinkRequests = 0, offscreenClicks = 0;
  const writes = new Map<string, number>(), persisted = new Set<string>();
  const targets: Record<string,Record<string,unknown>> = {};
  const close = (s: Server) => new Promise<void>(resolve => s.close(() => resolve()));
  async function listen(s: Server) {
    await new Promise<void>(resolve => s.listen(0,"127.0.0.1",resolve));
    const address = s.address();
    if (!address || typeof address === "string") throw Error("No fixture port");
    return "http://127.0.0.1:" + address.port;
  }
  const account = '<button aria-label="Fixture owner">Account</button>';
  const receipt = '<output role="status" aria-label="Compact saved">Saved</output>';
  const login = '<button aria-label="Fixture sign in" onclick="document.cookie=\'fixtureAccount=owner; path=/; SameSite=Strict\';location.reload()">Sign in</button>';
  function form(key: string, compact: boolean) {
    if (key === "policy-receipt") return '<form action="/save/policy-receipt" method="post"><select name="audience"><option value="public">Public</option><option value="owner-only"'+(compact?' selected':'')+'>Owner only</option></select><button type="submit">Save</button></form>';
    return '<form action="/save/'+key+'" method="post"><select name="density" aria-label="Density"><option value="large">Large</option><option value="compact"'+(compact?' selected':'')+'>Compact</option></select><button type="submit">Save</button></form>';
  }
  async function client() {
    const current = new Client({name:"fixture-goal-client",version:"1"});
    await current.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{Authorization:"Bearer test-only-node-auth"}}}));
    clients.push(current);
    return current;
  }
  let rpc: Client;
  async function goal(body: object, c = rpc) {
    const result = await c.callTool({name:"reach_goal_reconcile",arguments:{...body}});
    expect(result.isError,JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent as {status:string;humanSteps: unknown[]; steps: {id:string;code:string;state:string;ledger:{lastSuccessAt:string|null}}[]};
  }
  const action = (kind:string,target:string) => [{id:"settings",action:{kind,target}}];
  const enroll = () => writeFile(path.join(state,"goal-browser-targets.json"),JSON.stringify({version:1,targets}),{mode:0o600});
  async function goto(key: string) {
    await chrome.navigate(tab,origin+"/"+key);
    if (key !== "first" && (await chrome.snapshot(tab,50)).elements.some(e => e.name === "Fixture sign in")) await localLogin();
  }
  async function localLogin() {
    const snap = await chrome.snapshot(tab,50), button = snap.elements.find(e=>e.name==="Fixture sign in");
    expect(button).toBeDefined(); await chrome.act(tab,button!.ref,"click",undefined,origin);
    await chrome.waitFor(tab,{text:"Account",timeoutMs:2500});
  }
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(),"reach-goal-browser-"));
    state = path.join(root,"state"); await mkdir(state,{mode:0o700});
    sink=http.createServer((_req,res)=>{sinkRequests++;res.end("unexpected");});secondary=await listen(sink);
    server=http.createServer((req,res)=>{
      res.setHeader("cache-control","no-store");res.setHeader("content-type","text/html; charset=utf-8");
      const key=(req.url||"/").split("/").pop()!;
      const authenticated=(req.headers.cookie||"").includes("fixtureAccount=owner") &&
        (key !== "other-tab" || (req.headers.cookie||"").includes("fixtureExtra=yes"));
      if(key==="second-login"){res.setHeader("set-cookie","fixtureExtra=yes; Path=/; SameSite=Strict");res.end(account);return;}
      if(req.method==="POST" && req.url?.startsWith("/save/")){
        if(!authenticated){res.writeHead(403);res.end();return;}
        let bytes="";req.on("data",c=>bytes+=c);
        req.on("end",()=>{if(bytes!==(key==="policy-receipt"?"audience=owner-only":"density=compact")){res.writeHead(400);res.end();return;}
          writes.set(key,(writes.get(key)??0)+1);
          if(key!=="uncertain") persisted.add(key);
          res.writeHead(303,{location:key==="post-redirect"?secondary+"/blocked":"/"+key});res.end();});
        return;
      }
      if(key==="clicked"){offscreenClicks++;res.end();return;}
      if(key==="redirect"){res.writeHead(302,{location:secondary+"/blocked"});res.end();return;}
      res.end('<!doctype html><title>Isolated settings</title>'+(key==="base"?'<base href="'+secondary+'/">':"")+
        (key==="other-tab"?'<a href="/second-login" target="_blank">Sign in elsewhere</a>':"")+(authenticated?account:login)+
        (authenticated ? form(key,persisted.has(key))+(persisted.has(key)?(key==="policy-receipt"?'<output role="status" aria-label="Owner policy saved">Saved</output>':receipt):"")+
          (key==="destination"?'<button aria-label="Applications state">Applications</button>':"")+
          (key==="nav" || key==="badnav"?'<a style="position:absolute;top:14000px" href="/'+(key==="nav"?"destination":"redirect")+
            '" onclick="fetch(\'/clicked\')">Applications</a>':""):""));
    });
    origin=await listen(server);
    chrome=new PlaywrightBrowserAdapter(path.join(root,"chrome"));await chrome.start();tab=(await chrome.listTabs())[0]!.id;
    const workspace=path.join(root,"workspace"), policyFile=path.join(root,"operator-policy.json");
    await mkdir(workspace);
    await writeFile(policyFile,JSON.stringify({version:2,mode:"restricted",roots:[workspace],allowExecution:true}),{mode:0o600});
    const config=loadConfig({KRAKO_REACH_PROFILE:"desktop",MCP_AUTH_TOKEN:"test-only-node-auth",MCP_DEFAULT_CWD:workspace,KRAKO_REACH_POLICY_FILE:policyFile,KRAKO_REACH_STATE_DIR:state,KRAKO_REACH_CONSOLE_ENABLED:"true"},root);
    config.port=0;const services=createServices(config);services.browser=chrome;node=await startHttpServer(config,services);
    const address=node.httpServer.address();if(!address||typeof address==="string")throw Error("No node");
    endpoint=new URL("http://127.0.0.1:"+address.port+config.endpoint);rpc=await client();
    for(const key of ["first","next","stale","independent","duplicate","uncertain","revoked","boundary","base","post-redirect","other-tab","server-ahead","new-intent"]) {
      targets[key]={kind:"browser_apply",session:"managed",sourceUrl:origin+"/"+key,accountControl:"Fixture owner",expectedControl:"Compact saved",
        loginControl:"Fixture sign in",fieldName:"density",optionValue:"compact",submitUrl:origin+"/save/"+key,saveLabel:"Save"};
    }
    for(const [key,dest] of [["nav","destination"],["badnav","redirect"]] as const) {
      targets[key]={kind:"browser_observe",session:"managed",sourceUrl:origin+"/"+key,accountControl:"Fixture owner",expectedControl:"Applications state",
        loginControl:"Fixture sign in",link:{name:"Applications",destinationUrl:origin+"/"+dest}};
    }
    await enroll();
  },45000);
  afterAll(async()=>{
    for(const c of clients.reverse()) await c.close();
    clients=[];await node?.close();await chrome?.stop(true);if(server)await close(server);if(sink)await close(sink);
    if(root)await rm(root,{recursive:true,force:true,maxRetries:12,retryDelay:150});
  });

  it("T02 refreshes an actual signed-out session after device sign-in",async()=>{
    await goto("first");const goalId=randomUUID();
    const initial=await goal({goalId,steps:action("browser_apply","first")});
    expect(initial.steps[0]).toMatchObject({code:"browser_login_required",state:"needs_user"});
    expect(initial.humanSteps).toHaveLength(1);
    await localLogin();
    const resumed=await goal({goalId});expect(resumed.steps[0]).toMatchObject({code:"browser_saved_setting_verified"});
    expect(resumed.humanSteps).toHaveLength(0);expect(writes.get("first")).toBe(1);
  });
  it("T01 a new MCP client resumes a subsequent save in the same signed-in Chrome profile",async()=>{
    await goto("next");const goalId=randomUUID();const freshClient=await client();
    expect((await goal({goalId,steps:action("browser_apply","next")},freshClient)).status).toBe("verified");
    const retry=await goal({goalId},await client());
    expect(retry.status).toBe("verified");expect(retry.humanSteps).toHaveLength(0);expect(writes.get("next")).toBe(1);
  });
  it("T03 discards references from before a document-replacing form save and verifies the correct saved setting",async()=>{
    await goto("stale");const snap=await chrome.snapshot(tab,50), ref=snap.elements.find(e=>e.name==="Save")!.ref, goalId=randomUUID();
    expect((await goal({goalId,steps:action("browser_apply","stale")})).status).toBe("verified");
    await expect(chrome.act(tab,ref,"get_text",undefined,origin)).rejects.toMatchObject({code:"STALE_ELEMENT"});
    expect((await goal({goalId})).status).toBe("verified");
    expect(writes.get("stale")).toBe(1);expect(persisted.has("stale")).toBe(true);
  });
  it("T04 uses the exact enrolled link below the Chrome viewport and verifies the new page in place",async()=>{
    await goto("nav");const goalId=randomUUID();
    const result=await goal({goalId,steps:action("browser_observe","nav")});
    expect(result.steps[0]).toMatchObject({state:"verified",code:"browser_control_observed"});
    expect((await chrome.getTab(tab)).url).toBe(origin+"/destination"); expect(offscreenClicks).toBe(0);
    expect((await goal({goalId})).status).toBe("verified");
    await goto("nav");
    const check = await rpc.callTool({name:"reach_goal_check",arguments:{goalId}});
    expect(check.structuredContent).toMatchObject({status:"incomplete",humanSteps:[],steps:[{code:"browser_navigation_required"}],
      resume:{tool:"reach_goal_reconcile",connector:"reuse_the_original_host_connector"}});
    expect((await chrome.getTab(tab)).url).toBe(origin+"/nav");
    const next = (check.structuredContent as {resume:{tool:string;arguments:{goalId:string;expectedNodeId:string}}}).resume;
    const completed = await rpc.callTool({name:next.tool,arguments:next.arguments});
    expect(completed.structuredContent).toMatchObject({status:"verified",humanSteps:[]});
    expect((await chrome.getTab(tab)).url).toBe(origin+"/destination");
  });
  it("refuses a cross-origin redirect before the other server receives a request",async()=>{
    await goto("badnav");expect((await goal({goalId:randomUUID(),steps:action("browser_observe","badnav")})).status).toBe("incomplete");
    expect(sinkRequests).toBe(0);
  });
  it("T07 verifies only the saved Access policy while connector and origin prerequisites are still unavailable", async () => {
    const key = "policy-receipt", tunnel = randomUUID();
    targets[key] = { kind:"browser_apply", session:"managed", sourceUrl:origin+"/"+key,
      accountControl:"Fixture owner", expectedControl:"Owner policy saved", loginControl:"Fixture sign in",
      fieldName:"audience", optionValue:"owner-only", submitUrl:origin+"/save/"+key, saveLabel:"Save" };
    await enroll();
    const inactive = http.createServer();
    const unusedPort = Number(new URL(await listen(inactive)).port);
    await close(inactive);
    await writeFile(path.join(state,"goal-targets.json"),JSON.stringify({version:1,targets:{route:{tunnel},
      web:{origin:{port:unusedPort,path:"/health",service:"fixture-origin"}}}}),{mode:0o600});
    const inspect = infra.inspectInfraGoal;
    const spy = vi.spyOn(infra,"inspectInfraGoal").mockImplementation((op,svc,policy,dir,_runner,bind) =>
      inspect(op,svc,policy,dir,async(exe,args) => {
        expect(exe).toBe("cloudflared");
        expect(args).toEqual(["tunnel","list","--id",tunnel,"--output","json"]);
        return {ok:true,stdout:JSON.stringify([{id:tunnel,deleted_at:null,connections:[]}]),stderr:""};
      },bind));
    try {
      await goto(key);
      const result = await goal({goalId:randomUUID(),steps:[
        {id:"registration",action:{kind:"infra_tunnel_created",target:"route"}},
        {id:"connector",after:["registration"],action:{kind:"infra_tunnel_connected",target:"route"}},
        {id:"origin",action:{kind:"infra_origin_health",target:"web"}},
        {id:"access",action:{kind:"browser_apply",target:key}},
        {id:"public-dns",after:["connector","origin","access"],action:{kind:"infra_dns_delegation",target:"route"}}
      ]});
      expect(result.status).toBe("incomplete");
      expect(result.steps.map(s => [s.id,s.code])).toEqual([
        ["registration","tunnel_registration_verified"],["connector","tunnel_no_active_connector"],
        ["origin","origin_unavailable"],["access","browser_saved_setting_verified"],["public-dns","prerequisite_unverified"],
      ]);
      expect(persisted.has(key)).toBe(true); expect(writes.get(key)).toBe(1); expect(result.humanSteps).toEqual([]);
    } finally { spy.mockRestore(); }
  });
  it("T09 one request continues eligible settings work after scoped external refusal, before a second user message",async()=>{
    await goto("independent");const goalId=randomUUID();const result=await goal({goalId,steps:[
      {id:"transfer",action:{kind:"external_transfer",resourceId:"fixture"},required:false},...action("browser_apply","independent")],
      reportedDenials:[{stepId:"transfer",reason:"external_safety"}]});
    expect(result.steps.map(s=>s.state)).toEqual(["blocked","verified"]); expect(result.humanSteps).toHaveLength(0);
    expect(writes.get("independent")).toBe(1);expect(persisted.has("independent")).toBe(true);
  });
  it("T10 concurrent jobs, separate HTTP clients and a later retry cause only one server-side save",async()=>{
    await goto("duplicate");const ids=[randomUUID(),randomUUID()];
    await Promise.all(ids.map(goalId=>goal({goalId,steps:action("browser_apply","duplicate")})));
    for(const goalId of ids) expect((await goal({goalId},await client())).status).toBe("verified");
    expect(writes.get("duplicate")).toBe(1);
  });
  it("keeps an unverified outcome pending if the server accepts a save without retaining it",async()=>{
    await goto("uncertain");const goalId=randomUUID();
    for(const payload of [{goalId,steps:action("browser_apply","uncertain")},{goalId}]) {
      const result=await goal(payload);
      expect(result).toMatchObject({status:"incomplete",steps:[{state:"pending",code:"browser_save_awaiting_receipt"}]});
    }
    expect(writes.get("uncertain")).toBe(1);
  });
  it("refreshes a stale login page after the same browser profile signed in on another tab",async()=>{
    await chrome.navigate(tab,origin+"/other-tab");
    const before=await chrome.snapshot(tab,50);
    expect(before.elements.some(e=>e.name==="Fixture sign in")).toBe(true);
    await chrome.act(tab,before.elements.find(e=>e.name==="Sign in elsewhere")!.ref,"click",undefined,origin);
    // A new popup can report a partial inventory while its document settles.
    // Keep the existing 20 observations and 50 ms interval; click only once.
    let loginObserved = false;
    for (let n = 0; n < 20; n++) {
      const observation = await observeBrowserTabs(chrome);
      if (observation.tabs.some(t => t.url === origin + "/second-login")) { loginObserved = true; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(loginObserved).toBe(true);
    expect((await chrome.snapshot(tab,50)).elements.some(e=>e.name==="Fixture sign in")).toBe(true);
    const result=await goal({goalId:randomUUID(),steps:action("browser_apply","other-tab")});
    expect(result.status,JSON.stringify(result.steps)).toBe("verified");expect(result.humanSteps).toHaveLength(0);
    expect(writes.get("other-tab")).toBe(1);
  });
  it("rejects an external HTML base and blocks a post-save redirect before the other origin receives traffic",async()=>{
    for(const key of ["base","post-redirect"]) {
      await goto(key);const result=await goal({goalId:randomUUID(),steps:action("browser_apply",key)});
      expect(result.status).toBe("incomplete");expect(sinkRequests).toBe(0);
    }
    expect(writes.get("base")).toBeUndefined();expect(writes.get("post-redirect")).toBe(1);
  });
  it("refreshes a stale live selection before crediting a matching server read-back",async()=>{
    await goto("server-ahead");persisted.add("server-ahead");
    expect((await goal({goalId:randomUUID(),steps:action("browser_apply","server-ahead")})).status).toBe("verified");
    expect((await chrome.snapshot(tab,50)).elements.some(e=>e.name==="Compact saved")).toBe(true);
    expect(writes.get("server-ahead")).toBeUndefined();
  });
  it("only a new explicit goal reapplies a verified choice after an external reset",async()=>{
    await goto("new-intent");
    const goalId=randomUUID(), steps=action("browser_apply","new-intent");
    expect((await goal({goalId,steps})).status).toBe("verified");
    persisted.delete("new-intent");
    expect((await goal({goalId})).status).toBe("incomplete");
    expect(writes.get("new-intent")).toBe(1);
    expect((await goal({goalId:randomUUID(),steps})).status).toBe("verified");
    expect(writes.get("new-intent")).toBe(2);
  });
  it("T11 rechecks owner scope on resume and declines revoked or unbound settings",async()=>{
    await goto("revoked");const goalId=randomUUID();expect((await goal({goalId,steps:action("browser_apply","revoked")})).status).toBe("verified");
    delete targets.revoked;await enroll();const result=await goal({goalId});
    expect(result).toMatchObject({status:"incomplete",steps:[{code:"browser_target_not_enrolled",state:"blocked"}]});
    expect(writes.get("revoked")).toBe(1);
    await goto("boundary");
    expect((await goal({goalId:randomUUID(),steps:action("browser_apply","not-enrolled")})).status).toBe("incomplete");
    expect(writes.get("boundary")).toBeUndefined();
  });
  // Value: protects=partial inventory cannot prove target uniqueness, while an
  // unrelated failed tab cannot stop approved work; fails_when=consumers discard
  // incomplete metadata; why_new=earlier cases model whole-route failures only;
  // seam=none; no_claim=the unavailable row is synthetic, the settings save is real Chrome.
  it("keeps an uncertain matching tab pending and resumes an independent settings save once", async () => {
    targets["partial"]={...targets["next"],sourceUrl:origin+"/partial",submitUrl:origin+"/save/partial"};
    await enroll(); await goto("partial");
    const tabs = await chrome.listTabs(), goalId = randomUUID();
    const listing = vi.spyOn(chrome,"listTabs").mockRejectedValue(new BrowserTabEnumerationError({
      tabs, unavailable:[{id:"unobserved",code:"TAB_CHANGED"}], connected:true, complete:false,
      trackedTabs:tabs.length+1, observedAt:new Date().toISOString(),
    }));
    const reconcile = vi.spyOn(chrome,"reconcileGoalPage");
    try {
      const initial=await goal({goalId,steps:action("browser_apply","partial")});
      expect(initial.steps[0]).toMatchObject({state:"pending",code:"browser_tabs_incomplete"});
      expect(initial.humanSteps).toHaveLength(0);
      expect(reconcile).not.toHaveBeenCalled(); expect(writes.get("partial")??0).toBe(0);
      listing.mockRejectedValue(new BrowserTabEnumerationError({
        tabs, unavailable:[{id:"unobserved",code:"TAB_CRASHED",url:origin+"/unrelated",origin}],
        connected:true,complete:false,trackedTabs:tabs.length+1,observedAt:new Date().toISOString(),
      }));
      expect((await goal({goalId})).status).toBe("verified");
      expect(reconcile).toHaveBeenCalledTimes(1); expect(writes.get("partial")).toBe(1);
    } finally { listing.mockRestore(); reconcile.mockRestore(); }
  });

  it("keeps read-only goal checks incomplete when an unavailable page can be the source or destination", async () => {
    await goto("nav");
    const tabs = await chrome.listTabs(), goalId = randomUUID();
    const listing = vi.spyOn(chrome,"listTabs").mockRejectedValue(new BrowserTabEnumerationError({
      tabs, unavailable:[{id:"unobserved",code:"TAB_CRASHED",url:origin+"/destination",origin}],
      connected:true,complete:false,trackedTabs:tabs.length+1,observedAt:new Date().toISOString(),
    }));
    const beforeClicks = offscreenClicks;
    try {
      expect((await goal({goalId,steps:action("browser_observe","nav")})).steps[0])
        .toMatchObject({state:"pending",code:"browser_tabs_incomplete"});
      const checked=await rpc.callTool({name:"reach_goal_check",arguments:{goalId}});
      expect(checked.structuredContent).toMatchObject({status:"incomplete",steps:[{code:"browser_tabs_incomplete"}]});
      expect(offscreenClicks).toBe(beforeClicks);
    } finally { listing.mockRestore(); }
  });

});
