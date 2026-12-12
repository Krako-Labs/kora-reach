import { observeBrowserTabs } from "./browser-tab-observation.js";
import { createHash } from "node:crypto";
import { readPrivateGoalFile } from "./goal-target-file.js";
import { z } from "zod/v4";
import type { McpServices } from "./mcp-server.js";
import type { WorkspacePolicy } from "./workspace-policy.js";
import type { GoalObservation } from "./goal-observation.js";

const label = z.string().trim().min(1).max(160);
const pageUrl = z.url({ protocol: /^https?$/ }).max(1024).refine(value => {
  const url = new URL(value);
  return url.href === value && !url.username && !url.password && !url.search && !url.hash;
}, "Use the exact page URL without credentials, query or fragment.");
const session = {
  session: z.enum(["existing", "managed"]), sourceUrl: pageUrl, accountControl: label,
  expectedControl: label, loginControl: label.optional(),
};
const observe = z.strictObject({
  ...session, kind: z.literal("browser_observe"),
  link: z.strictObject({ name: label, destinationUrl: pageUrl }).optional(),
}).refine(a => !a.link || new URL(a.sourceUrl).origin === new URL(a.link.destinationUrl).origin);
const apply = z.strictObject({
  ...session, kind: z.literal("browser_apply"), fieldName: z.string().regex(/^[a-zA-Z][A-Za-z0-9_-]{0,63}$/),
  optionValue: z.string().min(1).max(128), submitUrl: pageUrl,
  saveLabel: z.enum(["Save", "Save changes", "Save settings"]),
}).refine(a => new URL(a.sourceUrl).origin === new URL(a.submitUrl).origin);
const recipe = z.union([observe, apply]).refine(a =>
  new Set([a.accountControl, a.expectedControl, ...(a.loginControl ? [a.loginControl] : [])]).size === (a.loginControl ? 3 : 2),
"Use different account, login, and outcome markers.");
export type GoalBrowserAction = z.infer<typeof recipe>;
const alias = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
export const browserActionSchema = z.discriminatedUnion("kind", [z.strictObject({kind:z.literal("browser_observe"),target:alias}), z.strictObject({kind:z.literal("browser_apply"),target:alias})]);
const registry = z.strictObject({version:z.literal(1), targets:z.record(alias,recipe)});
const hash = (object: unknown) => createHash("sha256").update(JSON.stringify(object)).digest("hex");

type BrowserRequest = z.infer<typeof browserActionSchema>;

async function readRecipe(stateDirectory: string, request: BrowserRequest) {
  const raw = await readPrivateGoalFile(stateDirectory, "goal-browser-targets.json");
  const parsed = registry.parse(JSON.parse(raw)).targets[request.target];
  return parsed?.kind === request.kind ? parsed : undefined;
}

// This path is intentionally independent from the execution adapter: it does
// not navigate or even contact the site to refresh a potentially stale login.
export async function inspectBrowserGoalReadOnly(request: BrowserRequest, services: McpServices, policy: WorkspacePolicy,
  stateDirectory: string, assertGrant: () => Promise<void>, boundDigest?: string): Promise<GoalObservation> {
  await assertGrant();
  if (!policy.policyCurrent) return {state:"blocked",code:"browser_policy_denied"};
  const action = await readRecipe(stateDirectory,request).catch(() => undefined);
  if (!action) return {state:"blocked",code:"browser_target_not_enrolled"};
  if (hash(action) !== boundDigest) return {state:"blocked",code:"browser_target_changed"};
  const browser = action.session === "managed" ? services.browser : services.existingChrome;
  if (!browser?.observeGoalPage) return {state:"pending",code:"browser_session_unavailable"};
  if (action.kind === "browser_apply") return {state:"pending",code:"browser_independent_receipt_required"};
  const urls = new Set([action.sourceUrl,action.link?.destinationUrl]);
  const observation = await observeBrowserTabs(browser);
  if (!observation.connected || observation.unavailable.some(tab => !tab.url || urls.has(tab.url)))
    return {state:"pending",code:"browser_tabs_incomplete"};
  const tabs = observation.tabs.filter(t => urls.has(t.url));
  if (tabs.length !== 1) return {state:"pending",code:tabs.length ? "browser_ambiguous_tab" : "browser_target_not_observed"};
  return browser.observeGoalPage(tabs[0]!.id,action);
}

export async function inspectBrowserGoal(request: z.infer<typeof browserActionSchema>, services: McpServices, policy: WorkspacePolicy,
  claimEffect: (recipeDigest: string,effectDigest: string) => Promise<boolean>, stateDirectory: string, assertGrant: () => Promise<void>,
  bindTarget: (digest: string) => Promise<boolean>, settleEffect?: (effect: string) => Promise<void>): Promise<GoalObservation> {
  const load = () => readRecipe(stateDirectory,request);
  const action = await load().catch(() => undefined);
  if (!action || action.kind !== request.kind) return {state:"blocked",code:"browser_target_not_enrolled"};
  const digest = hash(action);
  if (!await bindTarget(digest)) return {state:"blocked",code:"browser_target_changed"};
  const browser = action.session === "managed" ? services.browser : services.existingChrome;
  if (!browser?.reconcileGoalPage) return {state:"pending", code:"browser_session_unavailable"};
  const mutating = action.kind === "browser_apply" || !!action.link;
  const authorize = async (network = false) => {
    const live = await load().catch(() => undefined);
    if (!live || hash(live) !== digest) throw Object.assign(Error("The owner recipe changed"),{code:"BROWSER_TARGET_CHANGED"});
    await assertGrant();
    if (network || mutating) policy.execution();
  };
  const effect = action.kind === "browser_apply"
    ? hash([action.session,action.sourceUrl,action.accountControl,action.fieldName,action.optionValue,action.submitUrl]) : undefined;
  const claim = () => {
    if (!effect) throw Error("No save in this action.");
    return claimEffect(digest,effect);
  };
  const urls = new Set([action.sourceUrl]);
  if (action.kind === "browser_observe" && action.link) urls.add(action.link.destinationUrl);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await authorize();
      const observation = await observeBrowserTabs(browser);
      if (!observation.connected || observation.unavailable.some(tab => !tab.url || urls.has(tab.url)))
        return {state:"pending",code:"browser_tabs_incomplete"};
      const tabs = observation.tabs.filter(tab => urls.has(tab.url));
      if (tabs.length !== 1) return {state:"pending", code:tabs.length ? "browser_ambiguous_tab" : "browser_target_not_observed"};
      const result = await browser.reconcileGoalPage(tabs[0]!.id, action, claim, authorize);
      if (effect && result.state === "verified" && result.code === "browser_saved_setting_verified") {
        await authorize();
        await settleEffect?.(effect);
      }
      return result;
    } catch (error) {
      const code = (error as {code?: string}).code;
      if (code === "BROWSER_TARGET_CHANGED") return {state:"blocked",code:"browser_target_changed"};
      if (!policy.policyCurrent || (mutating && !policy.allowExecution)) return {state:"blocked",code:"browser_policy_denied"};
      if (!attempt && ["ECONNRESET","CDP_UNAVAILABLE","TAB_NOT_FOUND","BROWSER_NOT_RUNNING"].includes(code ?? "")) continue;
      return {state:"pending",code:"browser_observation_unavailable"};
    }
  }
  return {state:"pending", code:"browser_session_unavailable"};
}
