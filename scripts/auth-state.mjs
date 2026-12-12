#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const actions = new Set(["status", "deny", "resume"]);
const optionsAllowed = new Set(["--state-dir", "--failure-key", "--expected-revision"]);
const hash = /^[a-f0-9]{64}$/;

export async function authStateCli(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === "--help") return {
    usage: "node scripts/auth-state.mjs status|deny|resume --state-dir /absolute/active/reach-state --failure-key SHA256 [--expected-revision SHA256]",
    revision: "Run status first. deny and resume require that exact revision; stale changes are refused.",
    authority: "The local owner must authorize denial or resume. Same-UID file access is not proof of human presence. An agent must not use resume to override a user denial.",
    scope: "This manages retry metadata only. It never grants Workspace access, repairs credentials, changes Keychain or SSH trust, or verifies a subsequent Git operation.",
  };
  const action = args[0];
  if (!actions.has(action)) throw Error("Unknown authentication state action. Use --help.");
  const options = new Map();
  for (let index = 1; index < args.length; index++) {
    const key = args[index];
    if (!optionsAllowed.has(key) || options.has(key)) throw Error("Unknown or duplicate authentication state option.");
    const value = args[++index];
    if (!value || value.startsWith("--") || /[\0\r\n]/.test(value)) throw Error("Missing or invalid authentication state option value.");
    options.set(key, value);
  }
  const state = options.get("--state-dir"), key = options.get("--failure-key");
  if (!state || !path.isAbsolute(state)) throw Error("The active Reach state directory must be supplied as an absolute path.");
  if (!key || !hash.test(key)) throw Error("A valid failure key from authentication preflight is required.");
  const revision = options.get("--expected-revision");
  if (action !== "status" && (!revision || !hash.test(revision))) throw Error("Inspect status first and supply its exact expected revision.");
  if (action === "status" && revision !== undefined) throw Error("status does not accept an expected revision.");
  let AuthFailureStore;
  try { ({ AuthFailureStore } = await import("../apps/reach-node/dist/src/auth-failure-store.js")); }
  catch { throw Error("Build or install the current Reach Node before using authentication state management."); }
  const store = new AuthFailureStore(state);
  if (action === "deny") await store.recordDenial(key, revision);
  if (action === "resume") await store.resume(key, revision);
  return {
    action, observedAt: new Date().toISOString(), ...(await store.status(key)),
    credentialAccessVerified: false, workspaceAuthorizationChanged: false,
    ...(action === "resume" ? { nextAction: "Run a new approved preflight. Retry permission does not prove working authentication." } : {}),
  };
}

const publicErrors = new Set([
  "Unknown authentication state action. Use --help.",
  "Unknown or duplicate authentication state option.",
  "Missing or invalid authentication state option value.",
  "The active Reach state directory must be supplied as an absolute path.",
  "A valid failure key from authentication preflight is required.",
  "Inspect status first and supply its exact expected revision.",
  "status does not accept an expected revision.",
  "Build or install the current Reach Node before using authentication state management.",
  "Authentication state changed; inspect it again before the owner action",
  "Authentication failure key has no recorded state",
  "Authentication failure state is unavailable or unsafe",
]);
function runsAsMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}
if (runsAsMain()) {
  authStateCli().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    const action = actions.has(process.argv[2]) ? process.argv[2] : null;
    console.error(JSON.stringify({
      status: "failed", code: "AUTH_OWNER_ACTION_FAILED", phase: "owner_authentication_state",
      action, diagnosticId: randomUUID(), observedAt: new Date().toISOString(),
      outcomeUnverified: true, partialOutcomePossible: action === "deny" || action === "resume",
      error: publicErrors.has(error?.message) ? error.message : "Authentication state could not be verified. Inspect the selected local state; private file contents are withheld.",
      nextAction: "Inspect status before retrying any owner action. Do not delete failure metadata to bypass a denial.",
    }));
    process.exitCode = 1;
  });
}
