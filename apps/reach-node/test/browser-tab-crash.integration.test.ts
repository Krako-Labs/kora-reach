import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";
import { loadConfig } from "../src/config.js";
import { createServices } from "../src/mcp-server.js";
import { startHttpServer } from "../src/http-server.js";

// Value: protects=healthy tabs remain readable after a real renderer crash;
// fails_when=one crashed Page.title rejects all rows; why_new=existing Chrome tests
// never crash a renderer; seam=one utility-title request is held during the additional
// alternate-read phase; the later renderer crash is real. No claim of production or CI root-cause recovery.
describe.skipIf(process.platform !== "darwin")("isolated real Chrome tab failure", () => {
  it("keeps the same Chrome and authenticated healthy page after one renderer crashes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "reach-real-tab-crash-"));
    const browser = new PlaywrightBrowserAdapter(path.join(root,"profile"));
    const client = new Client({name:"owned-real-tab-crash",version:"1"});
    let node: Awaited<ReturnType<typeof startHttpServer>> | undefined, connected: Browser | undefined;
    const requests = { reads: 0, writes: 0 };
    const server = http.createServer((request,response) => {
      if (request.method !== "GET") { requests.writes++; response.writeHead(405).end(); return; }
      requests.reads++;
      response.setHeader("content-type","text/html");
      response.setHeader("cache-control","no-store");
      if (request.url === "/login") {
        response.setHeader("set-cookie","ownedAccount=fixture; Path=/; HttpOnly; SameSite=Strict");
        response.writeHead(303,{location:"/healthy"}).end(); return;
      }
      const authenticated=(request.headers.cookie??"").includes("ownedAccount=fixture");
      response.end("<!doctype html><title>"+(request.url==="/crash"?"Crash fixture":"Healthy fixture")+"</title>"+
        '<button aria-label="'+(authenticated?"Synthetic owner":"Sign in")+'">Account</button>');
    });
    const connect=chromium.connectOverCDP.bind(chromium);
    const connection=vi.spyOn(chromium,"connectOverCDP").mockImplementation(async (...args) => {
      const result=await connect(...args);connected=result;return result;
    });
    let chromePid: number | undefined, retained = false;
    try {
      await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
      const address=server.address();
      if (!address || typeof address==="string") throw Error("No owned fixture listener");
      const origin="http://127.0.0.1:"+address.port;
      await browser.start(); connection.mockRestore(); chromePid=browser.managedPid();
      if(!connected)throw Error("No owned Chrome connection");
      const healthy=connected.contexts()[0]!.pages()[0]!;
      await healthy.goto(origin+"/login");
      // A separately owned context keeps the intentionally crashed renderer
      // separate from the healthy authenticated fixture.
      const crashContext=await connected.newContext();
      const bad=await crashContext.newPage();await bad.goto(origin+"/crash");
      const initial=await browser.listTabs();
      const healthyTab=initial.find(tab=>tab.url===origin+"/healthy")!;
      const badTab=initial.find(tab=>tab.url===origin+"/crash")!;
      expect(healthyTab).toBeDefined();expect(badTab).toBeDefined();
      const token=randomUUID(),config=loadConfig({
        KRAKO_REACH_PROFILE:"desktop",MCP_AUTH_TOKEN:token,MCP_DEFAULT_CWD:root,
        KRAKO_REACH_STATE_DIR:path.join(root,"state"),KRAKO_REACH_CONSOLE_ENABLED:"false",
      },root);
      config.port=0;const services=createServices(config);services.browser=browser;
      node=await startHttpServer(config,services);
      const endpoint=node.httpServer.address();
      if(!endpoint||typeof endpoint==="string")throw Error("No owned MCP listener");
      await client.connect(new StreamableHTTPClientTransport(
        new URL("http://127.0.0.1:"+endpoint.port+"/mcp"),
        {requestInit:{headers:{Authorization:"Bearer "+token}}},
      ));
      // Failure injection holds only the utility title API. The main-context DOM
      // read, MCP call, browser process and document are all real and unchanged.
      const beforeDocument=await healthy.evaluate(()=>({
        title:document.title,url:location.href,timeOrigin:performance.timeOrigin,
      }));
      const beforeAlternateRequests={...requests},alternateStarted=performance.now();
      let releaseUtility: ((title:string)=>void)|undefined;
      const stalledTitle=vi.spyOn(healthy,"title").mockImplementation(()=>
        new Promise(resolve=>{releaseUtility=resolve;}));
      const actualMainRead=vi.spyOn(healthy,"evaluate");
      let alternateObservation: Record<string,unknown>;
      try {
        const recovered=await client.callTool({name:"browser_get_tab",arguments:{tabId:healthyTab.id}});
        expect(recovered.isError).not.toBe(true);
        expect(recovered.structuredContent).toMatchObject({
          id:healthyTab.id,title:beforeDocument.title,url:beforeDocument.url,
        });
        expect(stalledTitle).toHaveBeenCalledTimes(1);
        expect(actualMainRead).toHaveBeenCalledTimes(1);
        actualMainRead.mockRestore();
        const afterDocument=await healthy.evaluate(()=>({
          title:document.title,url:location.href,timeOrigin:performance.timeOrigin,
        }));
        expect(afterDocument).toEqual(beforeDocument);
        expect(browser.managedPid()).toBe(chromePid);
        expect(requests).toEqual(beforeAlternateRequests);
        alternateObservation={
          injection:"one unresolved utility Page.title call; no renderer or main-world injection",
          elapsedMs:performance.now()-alternateStarted,utilityRequests:1,actualMainReadCalls:1,
          observation:recovered.structuredContent,documentBefore:beforeDocument,documentAfter:afterDocument,
          pidUnchanged:browser.managedPid()===chromePid,
          requestsBefore:beforeAlternateRequests,requestsAfter:{...requests},
        };
      } finally {
        stalledTitle.mockRestore();actualMainRead.mockRestore();
        releaseUtility?.(beforeDocument.title);
      }
      const cdp=await crashContext.newCDPSession(bad);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const crashed=new Promise<void>((resolve,reject)=>{
        timeout=setTimeout(()=>reject(Error("Owned renderer crash event was not observed")),5000);
        bad.once("crash",()=>{clearTimeout(timeout);resolve();});
      });
      const requestsBefore={...requests};
      const started=performance.now();
      try {
        void cdp.send("Page.crash").catch(()=>undefined);
        await crashed;
      } finally { clearTimeout(timeout); }
      const result=await client.callTool({name:"browser_list_tabs",arguments:{}});
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        complete:false,connected:true,trackedTabs:2,
        tabs:[{id:healthyTab.id,title:"Healthy fixture"}],
        unavailable:[{id:badTab.id,code:"TAB_CRASHED"}],
      });
      const snapshot=await browser.snapshot(healthyTab.id,20);
      expect(snapshot.elements.some(element=>element.name==="Synthetic owner")).toBe(true);
      const healthyRead=await client.callTool({name:"browser_get_tab",arguments:{tabId:healthyTab.id}});
      expect(healthyRead.structuredContent).toMatchObject({id:healthyTab.id,title:"Healthy fixture"});
      expect(browser.managedPid()).toBe(chromePid);
      expect(requests).toEqual(requestsBefore);
      const again=await client.callTool({name:"browser_list_tabs",arguments:{}});
      expect(again.structuredContent).toMatchObject({
        complete:false,tabs:[{id:healthyTab.id}],unavailable:[{id:badTab.id,code:"TAB_CRASHED"}],
      });
      const evidence={
        source:"isolated actual Chrome + authenticated loopback MCP",chromePid,
        pidUnchanged:browser.managedPid()===chromePid,elapsedMs:performance.now()-started,
        observation:result.structuredContent,repeatedObservation:again.structuredContent,
        authenticatedHealthyPage:true,requestsBefore,requestsAfter:{...requests},
        alternateTitleObservation:alternateObservation,
        productionBrowserTouched:false,
      };
      const evidenceDir=process.env.KORA_TAB_QA_DIR;
      if(evidenceDir){
        await mkdir(evidenceDir,{recursive:true,mode:0o700});
        await writeFile(path.join(evidenceDir,"observation.json"),JSON.stringify(evidence,null,2)+"\n",{mode:0o600,flag:"wx"});
        await healthy.screenshot({path:path.join(evidenceDir,"healthy-after-crash.png")});
        retained=true;
      }
    } finally {
      connection.mockRestore();
      await client.close().catch(()=>undefined);
      await node?.close();
      await browser.stop(true);
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      await rm(root,{recursive:true,force:true,maxRetries:12,retryDelay:150});
      if(chromePid){
        let alive=false;try{process.kill(chromePid,0);alive=true;}catch{}
        expect(alive).toBe(false);
        if(retained)await writeFile(path.join(process.env.KORA_TAB_QA_DIR!,"cleanup.json"),
          JSON.stringify({ownedChromePid:chromePid,alive:false,profileRemoved:true})+"\n",{mode:0o600,flag:"wx"});
      }
    }
  },45_000);
});
