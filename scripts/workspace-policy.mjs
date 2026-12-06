#!/usr/bin/env node
import os from "node:os";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const actions = new Set(["status", "history", "grant", "revoke", "rebind", "recover"]);

function safeErrorMessage(error) {
  // JSON/Zod diagnostics can quote bytes or property names from a private file.
  if (error instanceof SyntaxError || error?.name === "ZodError") {
    return "The selected owner policy or saved history has invalid JSON or an unsupported schema. Check the selected policy path; file contents are withheld.";
  }
  return error instanceof Error ? error.message : "Owner policy operation failed.";
}

export async function workspacePolicyCli(args = process.argv.slice(2)) {
  const action = args[0] ?? "status";
  if (args.includes("--help")) return {
    usage: "node scripts/workspace-policy.mjs status|history|grant|revoke|rebind|recover [--state-dir /absolute/path | --policy-file /absolute/file] [--approve-path /absolute/project] [--create-root] [--expected-revision SHA256] [--dry-run] [--limit 20]",
    approval: "For a change, --approve-path is sufficient. An optional --path must identify the same path.",
    revision: "Without --expected-revision, the CLI reads the stored revision and makes one compare-and-swap attempt. It never retries a changed scope silently.",
    authority: "The local owner must already have authorized the exact project. OS UID is not proof of human presence.",
    execution: "Root changes preserve global host-account execution permission. Commands remain unsandboxed.",
    activation: "Install a managed-policy-capable runtime before the first managed change. A legacy binary cannot read managed revisions.",
    createRoot: "grant --create-root creates only the exact missing root under an existing parent, then registers it. macOS/Linux and Python 3 are required. A saved uncertain effect is never retried or removed automatically.",
  };
  if (!actions.has(action)) throw Error("Unknown workspace policy action. Use --help.");
  const options = new Map(), flags = new Set();
  for (let index = 1; index < args.length; index++) {
    const key = args[index];
    if (["--dry-run", "--create-root"].includes(key)) { if (flags.has(key)) throw Error("Duplicate option."); flags.add(key); continue; }
    if (!["--state-dir", "--policy-file", "--path", "--approve-path", "--expected-revision", "--limit"].includes(key) || options.has(key)) {
      throw Error("Unknown or duplicate workspace policy option.");
    }
    const value = args[++index];
    if (!value || value.startsWith("--") || /[\0\r\n]/.test(value)) throw Error("Missing or invalid option value.");
    options.set(key, value);
  }
  if (options.has("--state-dir") && options.has("--policy-file")) throw Error("Choose either state directory or policy file.");
  const state = options.get("--state-dir") ?? path.join(os.homedir(), ".local/share/kora-reach");
  const file = options.get("--policy-file") ?? path.join(state, "policy.json");
  if (!path.isAbsolute(state) || !path.isAbsolute(file)) throw Error("State and policy locations must be absolute.");
  const normalize = value => {
    if (value === undefined) return undefined;
    if (!path.isAbsolute(value)) throw Error("Project approval paths must be absolute.");
    return path.resolve(value);
  };
  const approvedPath = normalize(options.get("--approve-path")), targetPath = normalize(options.get("--path"));
  if (flags.has("--create-root") && (action !== "grant" || !approvedPath || options.get("--approve-path") !== approvedPath ||
      (options.has("--path") && options.get("--path") !== targetPath))) {
    throw Error("--create-root requires grant and an exact normalized --approve-path without traversal components.");
  }
  if (targetPath !== undefined && targetPath !== approvedPath) throw Error("--path and --approve-path must identify the same project.");
  let manageWorkspacePolicy;
  try { ({ manageWorkspacePolicy } = await import("../apps/reach-node/dist/src/workspace-policy-management.js")); }
  catch { throw Error("Build or install the current Reach Node before using owner policy management."); }
  const mutating = !["status", "history"].includes(action);
  try {
    let expectedRevision = options.get("--expected-revision");
    if (mutating && expectedRevision === undefined) {
      expectedRevision = (await manageWorkspacePolicy({ action: "status", policyFile: file })).revision;
    }
    return await manageWorkspacePolicy({ action, policyFile: file, path: targetPath ?? approvedPath,
      approvePath: approvedPath, expectedRevision, dryRun: flags.has("--dry-run"), createRoot: flags.has("--create-root"),
      limit: options.has("--limit") ? Number(options.get("--limit")) : undefined });
  } catch (error) {
    const message = safeErrorMessage(error);
    const failure = new Error(message);
    if (error && typeof error.code === "string") failure.code = error.code;
    if (error?.rootCreation) failure.rootCreation = error.rootCreation;
    failure.reconciliation = {
      policyFile: file, operationMayHaveCommitted: mutating && !flags.has("--dry-run"),
      inspect: [
        ["node", "scripts/workspace-policy.mjs", "status", "--policy-file", file, ...(flags.has("--create-root") && approvedPath ? ["--approve-path", approvedPath] : [])],
        ["node", "scripts/workspace-policy.mjs", "history", "--policy-file", file],
      ],
      instruction: "Inspect stored status after a failure. Use recover with the same approved path only for a valid pending transition. Do not restore an older policy or restart to bypass damaged managed state. A create-root intent can leave a created but ungranted root; do not remove it or replay an uncertain creation.",
    };
    throw failure;
  }
}

function runsAsMain() {
  // Node resolves filesystem aliases for import.meta.url. Resolve argv the same way.
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; } // An imported module may have an unrelated stdin/test entrypoint.
}

if (runsAsMain()) {
  workspacePolicyCli().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code)
      ? error.code : "WORKSPACE_POLICY_COMMAND_FAILED";
    console.error(JSON.stringify({ status: "failed", code, phase: "owner_policy_management",
      action: actions.has(process.argv[2]) ? process.argv[2] : null,
      diagnosticId: randomUUID(), observedAt: new Date().toISOString(), outcomeUnverified: true,
      partialOutcomePossible: Boolean(error?.reconciliation?.operationMayHaveCommitted),
      error: safeErrorMessage(error),
      ...(error?.rootCreation ? { rootCreation: error.rootCreation } : {}),
      ...(error?.reconciliation ? { reconciliation: error.reconciliation } : {}) }));
    process.exitCode = 1;
  });
}
