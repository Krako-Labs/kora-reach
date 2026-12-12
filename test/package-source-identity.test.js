import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

test("packager refuses to stamp HEAD onto a tree with untracked source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kora-build-source-gate-"));
  try {
    const scripts = path.join(root, "scripts");
    await mkdir(scripts);
    const tool = path.join(scripts, "package-node.mjs");
    await writeFile(tool, await readFile(new URL("../scripts/package-node.mjs", import.meta.url)));
    const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q");
    git("add", "scripts/package-node.mjs");
    git("-c", "user.name=KORA-Test", "-c", "user.email=test@example.invalid",
      "commit", "-q", "-m", "isolated test");
    const newSource = path.join(root, "new-untracked-source.ts");
    await writeFile(newSource, "export const feature = true;\n");
    const out = path.join(root, "candidate");
    const result = spawnSync(process.execPath, [tool, out], { cwd: root, encoding: "utf8" });
    assert.notEqual(result.status, 0, "dirty source must block packaging");
    assert.match(result.stderr, /Package refused: commit all intended source/);
    await assert.rejects(stat(out), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Value: protects=source-identified node archive includes its child runtime; fails_when=packager accepts a build missing a fixed worker artifact; why_new=source-cleanliness test stops before build/copy; seam=none; no_claim=actual TypeScript worker or production behavior
const taskAccessRuntime = {
  version: 1,
  supervisor: "apps/reach-node/dist/src/task-access-isolation.js",
  worker: "apps/reach-node/dist/src/task-access-worker.js",
  protocol: "apps/reach-node/dist/src/task-access-protocol.js",
};
async function runtimePackageFixture(omit) {
  const fixture=await mkdtemp(path.join(os.tmpdir(),"kora-worker-package-"));
  const root=path.join(fixture,"repository"),output=path.join(fixture,"output");
  await mkdir(root);
  const files={
    ".gitignore":"apps/reach-node/dist/\n",
    "package.json":'{"name":"fixture","version":"0.0.0","type":"module"}\n',
    "bin/kora.js":"// fixture CLI\n","src/core.js":"// fixture core\n",
    "LICENSE":"fixture license\n","NOTICE":"fixture notice\n","README.md":"fixture readme\n",
    "docs/CHATGPT_FIRST_MCP.md":"fixture chat docs\n","docs/VERIFIED_CONTROL_QC.md":"fixture qc docs\n",
    "docs/BROWSER_TAB_RECOVERY.md":await readFile(new URL("../docs/BROWSER_TAB_RECOVERY.md",import.meta.url),"utf8"),
    "docs/BROWSER_OWNER_HANDOFF.md":await readFile(new URL("../docs/BROWSER_OWNER_HANDOFF.md",import.meta.url),"utf8"),
    "scripts/workspace-policy.mjs":"// fixture policy CLI\n","scripts/access-doctor.mjs":"// fixture diagnostics\n",
    "docs/WORKSPACE_AUTHORIZATION.md":"fixture policy docs\n",
    "scripts/auth-state.mjs":"// fixture auth owner CLI\n","docs/NONINTERACTIVE_AUTH.md":"fixture auth docs\n",
    "scripts/transfer-folders.py":"# fixture local transfer\n","scripts/transfer-peer.py":"# fixture peer transfer\n",
    "docs/FOLDER_TRANSFERS.md":"fixture transfer docs\n",
    "apps/reach-node/package.json":JSON.stringify({name:"fixture-node",version:"0.0.0",type:"module",scripts:{build:"node build.mjs"}}),
    "apps/reach-node/package-lock.json":'{"lockfileVersion":3}\n',
    "apps/reach-node/src/auth-execution.js":"// authentication guard fixture\n",
    "apps/reach-node/build.mjs":'import {mkdir,writeFile,readFile} from "node:fs/promises";\n' +
      'await mkdir("dist/src",{recursive:true});\n' +
      'await writeFile("dist/src/auth-execution.js",await readFile("src/auth-execution.js"));\n' +
      'await writeFile("dist/src/server.js","// server fixture\\n");\n' +
      'for(const name of '+JSON.stringify(["task-access-isolation","task-access-worker","task-access-protocol"].filter(name=>name!==omit))+')'+
      ' await writeFile("dist/src/"+name+".js","// "+name+" fixture\\n");\n',
  };
  for(const [relative,content] of Object.entries(files)) {
    const target=path.join(root,relative);await mkdir(path.dirname(target),{recursive:true});await writeFile(target,content);
  }
  const tool=path.join(root,"scripts/package-node.mjs");
  await writeFile(tool,await readFile(new URL("../scripts/package-node.mjs",import.meta.url)));
  const git=(...args)=>execFileSync("git",args,{cwd:root,stdio:"pipe"});
  git("init","-q");git("add",".");
  git("-c","user.name=KORA-Test","-c","user.email=test@example.invalid","commit","-q","-m","isolated package fixture");
  const result=spawnSync(process.execPath,[tool,output],{cwd:root,encoding:"utf8",timeout:15000});
  return {fixture,output,result};
}

test("node package archive declares and carries its fixed task access runtime",async()=>{
  const f=await runtimePackageFixture();
  try {
    assert.equal(f.result.status,0,f.result.stderr);
    const report=JSON.parse(f.result.stdout.trim().split("\n").at(-1));
    const manifest=JSON.parse(execFileSync("/usr/bin/tar",["-xOzf",report.archive,"kora-reach-node/BUILD.json"],{encoding:"utf8"}));
    assert.deepEqual(manifest.taskAccessRuntime,taskAccessRuntime);
    const recoveryDocs=execFileSync("/usr/bin/tar",
      ["-xOzf",report.archive,"kora-reach-node/docs/BROWSER_TAB_RECOVERY.md"],{encoding:"utf8"});
    assert.equal(recoveryDocs,await readFile(new URL("../docs/BROWSER_TAB_RECOVERY.md",import.meta.url),"utf8"),
      "the node archive must preserve the browser recovery guide");
    const ownerDocs=execFileSync("/usr/bin/tar",
      ["-xOzf",report.archive,"kora-reach-node/docs/BROWSER_OWNER_HANDOFF.md"],{encoding:"utf8"});
    assert.equal(ownerDocs,await readFile(new URL("../docs/BROWSER_OWNER_HANDOFF.md",import.meta.url),"utf8"),
      "the node archive must preserve the owner handoff guide");
    for (const relative of ["apps/reach-node/src/auth-execution.js", "apps/reach-node/dist/src/auth-execution.js"]) {
      const bytes=execFileSync("/usr/bin/tar",["-xOzf",report.archive,"kora-reach-node/"+relative],{encoding:"utf8"});
      assert.equal(bytes,"// authentication guard fixture\n");
    }
    for(const relative of ["scripts/auth-state.mjs","docs/NONINTERACTIVE_AUTH.md"]) {
      const bytes=execFileSync("/usr/bin/tar",["-xOzf",report.archive,"kora-reach-node/"+relative],{encoding:"utf8"});
      assert.ok(bytes.includes("fixture auth"));
    }
    for(const [role,relative] of Object.entries(taskAccessRuntime)) {
      if(role==="version") continue;
      const bytes=execFileSync("/usr/bin/tar",["-xOzf",report.archive,"kora-reach-node/"+relative],{encoding:"utf8"});
      assert.equal(bytes,"// "+path.basename(relative,".js")+" fixture\n");
    }
  } finally {await rm(f.fixture,{recursive:true,force:true});}
});
for(const name of ["task-access-isolation","task-access-worker","task-access-protocol"]) {
  test("node packaging rejects a compiled task access runtime without "+name,async()=>{
    const f=await runtimePackageFixture(name);
    try {
      assert.notEqual(f.result.status,0,"incomplete runtime must block packaging");
      assert.match(f.result.stderr,/task access runtime/i);
      await assert.rejects(stat(f.output),{code:"ENOENT"});
    } finally {await rm(f.fixture,{recursive:true,force:true});}
  });
}
