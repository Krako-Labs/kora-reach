import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReachOAuthProvider } from "../src/oauth.js";
import { loadConfig } from "../src/config.js";
import { startHttpServer } from "../src/http-server.js";
import { createServices } from "../src/mcp-server.js";
import * as goalWriter from "../src/goal-checkpoint-writer.js";
import * as infra from "../src/goal-infra-recovery.js";
import { RecoveryCheckpoint } from "../src/goal-recovery-store.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-goal-regression-"));
  cleanup.push(() => rm(root, {recursive:true, force:true}));
  const state = path.join(root,"state"), workspace=path.join(root,"workspace"), policy=path.join(root,"policy.json");
  await mkdir(state, {mode:0o700}); await mkdir(workspace);
  await writeFile(policy, JSON.stringify({version:2, mode:"restricted", roots:[workspace], allowExecution:true}), {mode:0o600});
  const evidence: {service:string; reads:number; beforeReply?: () => Promise<void>} = {service:"sample-app", reads:0};
  const app = createServer(async (_req,res) => {
    evidence.reads++;
    await evidence.beforeReply?.();
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({service:evidence.service, status:"ok"}));
  });
  await new Promise<void>(resolve=>app.listen(0,"127.0.0.1",resolve));
  cleanup.push(()=>new Promise<void>(resolve=>app.close(()=>resolve())));
  const address=app.address();
  if (!address || typeof address==="string") throw Error("Missing test port");
  const service = {origin:{port:address.port, path:"/health", service:"sample-app"}};
  const tunnel=randomUUID();
  const registry={version:1,targets:{site:service, route:{tunnel}, host:{ssh:{address:"127.0.0.1",port:address.port}}}};
  const registryFile=path.join(state,"goal-targets.json");
  await writeFile(registryFile, JSON.stringify(registry),{mode:0o600});
  return {root,state,workspace,policy,evidence,tunnel,registry,registryFile};
}
async function connect(f: Awaited<ReturnType<typeof fixture>>, token="synthetic-recovery-token", useOAuth=false, withPolicy=true) {
  const cfg=loadConfig({KRAKO_REACH_PROFILE:"server",MCP_HOST:"127.0.0.1",MCP_AUTH_TOKEN:token,MCP_DEFAULT_CWD:f.workspace,
    ...(useOAuth ? {MCP_OAUTH_ENABLED:"true", MCP_OAUTH_APPROVAL_KEY:"fixture-approval-key", MCP_PUBLIC_URL:"http://127.0.0.1:34567"} : {}),
    ...(withPolicy ? {KRAKO_REACH_POLICY_FILE:f.policy} : {}),KRAKO_REACH_STATE_DIR:f.state,MCP_OAUTH_STATE_FILE:path.join(f.root,"oauth.json")},f.root);
  let clientId: string | undefined;
  if (useOAuth) {
    const issuer = new ReachOAuthProvider(cfg);
    const client = await issuer.clientsStore.registerClient({redirect_uris:["http://localhost/callback"],token_endpoint_auth_method:"none"});
    clientId = client.client_id;
    const pair = await issuer.clientsStore.issueTokenPair(clientId,["mcp:tools"],cfg.oauthResourceUrl!);
    token = pair.access_token;
  }
  cfg.port=0;
  const node=await startHttpServer(cfg,createServices(cfg));
  let closed=false;
  const close=async()=>{if (!closed){closed=true; await node.close();}};
  cleanup.push(close);
  const address=node.httpServer.address();
  if (!address || typeof address==="string") throw Error("Missing MCP test port");
  const baseUrl = "http://127.0.0.1:"+address.port;
  let id=0;
  async function raw(args: unknown, authenticated=true, name="reach_goal_reconcile") {
    const result=await fetch(baseUrl+cfg.endpoint,{
      method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",...(authenticated?{Authorization:"Bearer "+token}:{})},
      body:JSON.stringify({jsonrpc:"2.0",id:++id,method:"tools/call",params:{name,arguments:args}})
    });
    return {status:result.status,body:await result.json()};
  }
  async function call(args:unknown, name="reach_goal_reconcile"){
    const response=await raw(args,true,name);
    expect(response.status).toBe(200);expect(response.body.error).toBeUndefined();expect(response.body.result.isError).not.toBe(true);
    return response.body.result.structuredContent;
  }
  const revoke = async () => {
    if (!clientId) throw Error("No OAuth fixture configured");
    const res = await fetch(baseUrl+"/revoke",{method:"POST",body:new URLSearchParams({client_id:clientId,token})});
    expect(res.status).toBe(200);
  };
  return {raw,call,close,revoke,baseUrl};
}
const health={id:"origin",action:{kind:"infra_origin_health",target:"site"}};
const transfer={id:"transfer",action:{kind:"external_transfer",resourceId:"private-transfer"}};
const ssh={id:"host",action:{kind:"infra_ssh_trust",target:"host"}};

describe("scoped goal reconciliation through an authenticated MCP request",()=>{
  it("T06/T09 continues independent work in the first request and never treats a reported external refusal as a device observation",async()=>{
    const f=await fixture(), node=await connect(f), goalId=randomUUID();
    const first=await node.call({goalId,steps:[transfer,health],reportedDenials:[{stepId:"transfer",reason:"unknown_external_denial"}]});
    expect(first.status).toBe("incomplete");expect(first.humanSteps).toEqual([]);
    expect(first.steps).toMatchObject([{id:"transfer",state:"blocked",source:"host_report",ledger:null},{id:"origin",state:"verified",source:"reach_observation"}]);
    expect(f.evidence.reads).toBe(1);
    const previous=first.steps[1].ledger.lastSuccessAt;
    await node.close();f.evidence.service="different-app";
    const resumed=await (await connect(f)).call({goalId});
    expect(resumed.steps).toMatchObject([{id:"transfer",state:"blocked"},{id:"origin",state:"failed",code:"origin_identity_mismatch",ledger:{attempts:2,lastSuccessAt:previous}}]);
    expect(resumed.verifiedRequired).toBe(0);
  });
  it("returns a retryable first-request receipt when its writer is busy, preserving the plan and reported boundary", async () => {
    const f = await fixture(), node = await connect(f);
    vi.spyOn(goalWriter, "withGoalWriter").mockRejectedValueOnce(new goalWriter.GoalWriterBusy());
    const args = {goalId:randomUUID(), steps:[{...transfer,required:false},health],
      reportedDenials:[{stepId:"transfer",reason:"external_safety"}]};
    const busy = await node.call(args);
    expect(busy).toMatchObject({status:"incomplete",code:"goal_writer_busy",retryable:true,humanSteps:[],steps:[],
      resume:{tool:"reach_goal_reconcile",arguments:{...args,expectedNodeId:busy.nodeId}}});
    expect(f.evidence.reads).toBe(0);
    const resumed = await node.call(busy.resume.arguments, busy.resume.tool);
    expect(resumed.status).toBe("verified");
    expect(resumed.steps).toMatchObject([{code:"external_safety",source:"host_report"},{state:"verified"}]);
    expect(f.evidence.reads).toBe(1);
  });
  it("continues an independent check while a different request holds the browser writer", async () => {
    const f = await fixture(), node = await connect(f);
    const withWriter = goalWriter.withGoalWriter;
    vi.spyOn(goalWriter, "withGoalWriter").mockImplementation((directory, run) => {
      if (path.basename(directory) === "browser-writer") throw new goalWriter.GoalWriterBusy();
      return withWriter(directory, run);
    });
    const res = await node.call({goalId:randomUUID(),steps:[{id:"save",action:{kind:"browser_apply",target:"prefs"}},health]});
    expect(res.status).toBe("incomplete");
    expect(res.humanSteps).toEqual([]);
    expect(res.steps).toMatchObject([{state:"pending",code:"goal_writer_busy",source:"coordination",ledger:null,retryable:true},
      {state:"verified",source:"reach_observation"}]);
    expect(f.evidence.reads).toBe(1);
  });
  it("T07 distinguishes a registered tunnel, disconnected connector and wrong origin; gated work stays undispatched",async()=>{
    const f=await fixture(), node=await connect(f);
    const inspect=infra.inspectInfraGoal;
    vi.spyOn(infra,"inspectInfraGoal").mockImplementation((action,services,policy,dir,run,bind)=>inspect(action,services,policy,dir,
      async (file,args)=>{
        expect(file).toBe("cloudflared");expect(args).toEqual(["tunnel","list","--id",f.tunnel,"--output","json"]);
        return {ok:true,stdout:JSON.stringify([{id:f.tunnel,deleted_at:null,connections:[]}]),stderr:""};
      },bind));
    f.evidence.service="wrong-service";
    const response=await node.call({goalId:randomUUID(),steps:[
      {id:"public-check",after:["connector","origin"],action:{kind:"infra_dns_delegation",target:"route"}},
      {id:"connector",after:["registered"],action:{kind:"infra_tunnel_connected",target:"route"}},
      {id:"registered",action:{kind:"infra_tunnel_created",target:"route"}},health
    ]});
    expect(response.status).toBe("incomplete");expect(response.humanSteps).toEqual([]);
    expect(response.steps).toMatchObject([{id:"registered",state:"verified"},{id:"connector",code:"tunnel_no_active_connector"},
      {id:"origin",code:"origin_identity_mismatch"},{id:"public-check",source:"dependency",code:"prerequisite_unverified",ledger:null}]);
    expect(f.evidence.reads).toBe(1);
  });
  it("T11 asks for only the necessary trust action after independent work; an optional missing pin cannot interrupt a verified goal",async()=>{
    const f=await fixture(), node=await connect(f);
    const out=await node.call({goalId:randomUUID(),steps:[ssh,health]});
    expect(out.humanSteps).toEqual([{stepId:"host",reason:"ssh_pin_required",action:"confirm_the_exact_host_key_with_a_trusted_operator"}]);
    expect(out.steps[1].state).toBe("verified");expect(f.evidence.reads).toBe(1);
    const optional=await node.call({goalId:randomUUID(),steps:[{...ssh,required:false},health]});
    expect(optional.status).toBe("verified");expect(optional.humanSteps).toEqual([]);
    await writeFile(f.policy,JSON.stringify({version:2,mode:"restricted",roots:[f.workspace],allowExecution:false}));
    const revoked=await node.raw({goalId:out.goalId});
    expect(revoked.body.result.structuredContent.errorDetails.code).toBe("POLICY_CHANGED");
  });
  it("rejects cycles, caller-declared success, plan changes and grant changes; seals the saved recipe and rejects tampering",async()=>{
    const f=await fixture(), node=await connect(f), goalId=randomUUID();
    expect((await node.raw({goalId,steps:[health]},false)).status).toBe(401);
    const cycle=await node.raw({goalId,steps:[{...health,after:["origin"]}]});
    expect(cycle.body.result.isError).toBe(true);
    const claim=await node.raw({goalId,steps:[{...health,verified:true}]});
    expect(Boolean(claim.body.error || claim.body.result?.isError)).toBe(true);
    const first=await node.call({goalId,steps:[health]});
    expect(first.status).toBe("verified");
    expect((await node.raw({goalId,steps:[ssh]})).body.result.isError).toBe(true);
    f.registry.targets.site.origin.path="/other-health";
    await writeFile(f.registryFile,JSON.stringify(f.registry));
    expect((await node.call({goalId})).steps[0]).toMatchObject({state:"blocked",code:"infra_target_changed"});
    expect(f.evidence.reads).toBe(1);
    await node.close();
    const other=await connect(f,"different-synthetic-token");
    expect((await other.raw({goalId})).body.result.isError).toBe(true);
    await other.close();
    const dirs=await readdir(path.join(f.state,"goal-recovery"));
    expect(dirs).toHaveLength(1);
    const file=path.join(f.state,"goal-recovery",dirs[0]!,"checkpoint.json");
    const contents=await readFile(file,"utf8");
    expect(contents).not.toContain("infra_origin_health");expect(contents).not.toContain("synthetic-recovery-token");
    await writeFile(file,JSON.stringify({body:"invalid",iv:"invalid",tag:"invalid"}));
    const after=await connect(f);
    expect((await after.raw({goalId})).body.result.isError).toBe(true);
    expect(f.evidence.reads).toBe(1);
  });
  it("rejects the wrong device before probing and returns a connector-bound resume descriptor",async()=>{
    const f=await fixture(), node=await connect(f), goalId=randomUUID();
    const wrong=await node.call({goalId,expectedNodeId:"node_"+randomUUID(),steps:[health]});
    expect(wrong.status).toBe("wrong_node");expect(wrong.steps).toEqual([]);expect(f.evidence.reads).toBe(0);
    const correct=await node.call({goalId,expectedNodeId:wrong.observedNodeId,steps:[health]});
    expect(correct.resume).toEqual({tool:"reach_goal_check",arguments:{goalId,expectedNodeId:wrong.observedNodeId},connector:"reuse_the_original_host_connector"});
    expect((await node.call(correct.resume.arguments,correct.resume.tool)).status).toBe("verified");
  });
  it("allows an explicit full policy that protects device state; refuses legacy policy before creating a goal",async()=>{
    const f=await fixture();
    const legacy=await connect(f,undefined,false,false);
    const denied=await legacy.raw({goalId:randomUUID(),steps:[health]});
    expect(denied.body.result.structuredContent.errorDetails.code).toBe("SCOPED_POLICY_REQUIRED");expect(f.evidence.reads).toBe(0);
    await expect(readdir(path.join(f.state,"goal-recovery"))).rejects.toHaveProperty("code","ENOENT");
    await legacy.close();
    await writeFile(f.policy, JSON.stringify({version:2,mode:"full"}));
    const full=await connect(f), goalId=randomUUID();
    const result=await full.call({goalId,steps:[health]});
    expect((await full.call(result.resume.arguments,result.resume.tool)).status).toBe("verified");
    const read=await fetch(full.baseUrl+"/mcp",{method:"POST",headers:{"Content-Type":"application/json",
      Accept:"application/json, text/event-stream",Authorization:"Bearer synthetic-recovery-token"},body:JSON.stringify({
      jsonrpc:"2.0",id:901,method:"tools/call",params:{name:"read_file",arguments:{path:f.registryFile}}
    })});
    expect((await read.json()).result.isError).toBe(true);
  });
  it("read-only status cannot admit a plan, execute a write, navigate, or change the private checkpoint",async()=>{
    const f=await fixture(), node=await connect(f), goalId=randomUUID(), reader="reach_goal_check";
    expect((await node.raw({goalId},true,reader)).body.result.isError).toBe(true);
    await expect(readdir(path.join(f.state,"goal-recovery"))).rejects.toHaveProperty("code","ENOENT");
    const writer=await node.call({goalId,steps:[health,{...transfer,required:false}]});
    const root=path.join(f.state,"goal-recovery"), [dir]=await readdir(root);
    const file=path.join(root,dir!,"checkpoint.json"), before=await readFile(file,"utf8");
    f.evidence.service="another-app";
    const result=await node.call(writer.resume.arguments,reader);
    expect(result.steps[0]).toMatchObject({state:"failed",code:"origin_identity_mismatch",ledger:{attempts:1,last:{state:"verified"}}});
    expect(await readFile(file,"utf8")).toBe(before);
    for (const extra of [{steps:[ssh]},{reportedDenials:[{stepId:"transfer",reason:"external_safety"}]}]) {
      const forged=await node.raw({goalId,...extra},true,reader);
      expect(Boolean(forged.body.error||forged.body.result?.isError)).toBe(true);
    }
    expect((await node.call({goalId,expectedNodeId:"node_"+randomUUID()},reader)).steps).toEqual([]);
    expect(f.evidence.reads).toBe(2);
  });
  it("honors a real OAuth revocation during an admitted request, before the next operation runs",async()=>{
    const f=await fixture(), node=await connect(f,undefined,true);
    f.evidence.beforeReply=node.revoke;
    const attempt=await node.raw({goalId:randomUUID(),steps:[health,{...health,id:"second"}]});
    expect(attempt.status).toBe(200);expect(attempt.body.result.isError).toBe(true);
    expect(f.evidence.reads).toBe(1);
    expect((await node.raw({goalId:randomUUID(),steps:[health]})).status).toBe(401);
  });
  it("does a bounded recheck in the same request and unlocks a previously gated independent receipt",async()=>{
    const f=await fixture(), node=await connect(f);
    const inspect=infra.inspectInfraGoal;
    const tunnelResponses=[[],[{id:randomUUID(),is_pending_reconnect:false}]];
    const spy=vi.spyOn(infra,"inspectInfraGoal").mockImplementation((action,services,policy,dir,_run,bind) =>
      inspect(action,services,policy,dir,async()=>({ok:true,stderr:"",stdout:JSON.stringify([{id:f.tunnel,deleted_at:null,connections:tunnelResponses.shift()}])}),bind));
    const result=await node.call({goalId:randomUUID(),steps:[
      {...health,after:["connector"]},{id:"connector",action:{kind:"infra_tunnel_connected",target:"route"}}
    ]});
    expect(result.status).toBe("verified");expect(result.humanSteps).toEqual([]);
    expect(result.steps[0].ledger.attempts).toBe(2);expect(f.evidence.reads).toBe(1);
    spy.mockRestore();
  });
  it("reserves a specific operation once across goals, concurrent calls and separate store instances",async()=>{
    const f=await fixture(), a=new RecoveryCheckpoint(f.state,"user-grant","node-id",randomUUID()), b=new RecoveryCheckpoint(f.state,"user-grant","node-id",randomUUID());
    await a.update(true,async()=>undefined);await b.update(true,async()=>undefined);
    const action=["browser_apply","same-enrolled-account-and-operation"];
    const claims=await Promise.all([a,b,a,b].map(c=>c.claimEffect(action)));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});
