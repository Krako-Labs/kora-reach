import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { VerifiedRequestAuth } from "./auth.js";
import type { AppConfig } from "./config.js";
import type { McpServices } from "./mcp-server.js";
import { PolicyDenied, type WorkspacePolicy } from "./workspace-policy.js";
import { runAuditedTool } from "./tool-result.js";
import { GoalWriterBusy } from "./goal-checkpoint-writer.js";
import { RecoveryCheckpoint } from "./goal-recovery-store.js";
import { browserActionSchema, inspectBrowserGoal, inspectBrowserGoalReadOnly } from "./goal-browser-recovery.js";
import { infraActionSchema, inspectInfraGoal } from "./goal-infra-recovery.js";
import type { GoalObservation } from "./goal-observation.js";

const label = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/).refine(id => !Object.hasOwn(Object.prototype, id));
const actionSchema = z.union([
  browserActionSchema, infraActionSchema,
  z.strictObject({ kind: z.literal("external_transfer"), resourceId: label })
    .describe("A separately operated transfer. Supply only an opaque resource label. Reach neither transfers credentials nor observes this external host operation."),
]);
const stepSchema = z.strictObject({
  id: label, after: z.array(label).max(12).default([]), required: z.boolean().default(true), action: actionSchema,
});
const planSchema = z.array(stepSchema).min(1).max(12);
const denialSchema = z.strictObject({ stepId: label, reason: z.enum(["external_safety", "permission_denied", "unknown_external_denial"]) });
const input = z.strictObject({
  goalId: z.uuid().describe("A stable UUID for this goal. Reuse it on a later turn or after reconnection."),
  expectedNodeId: z.string().regex(/^node_[0-9a-f-]{36}$/).optional().describe("The device ID from a prior resume descriptor or authenticated preflight. A mismatch runs no steps."),
  steps: planSchema.optional().describe("Immutable scoped plan. Omit when resuming by goal ID. Declare actual acceptance steps as required and alternative or diagnostic paths as optional."),
  reportedDenials: z.array(denialSchema).max(12).optional()
    .describe("An external refusal concerning a declared external_transfer. Use unknown_external_denial when the host supplied no cause. Its scope does not include browser or infrastructure work."),
});
const observation = z.strictObject({
  state: z.enum(["verified","blocked","pending","needs_user","failed"]),
  code: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,95}$/),
});
const rowSchema = z.strictObject({
  lastObservedAt: z.iso.datetime(), lastSuccessAt: z.iso.datetime().nullable(), lastFailureAt: z.iso.datetime().nullable(),
  last: observation, attempts: z.number().int().nonnegative(),
});
const checkpointSchema = z.strictObject({
  version: z.literal(1), steps: planSchema, bindings: z.record(label, z.string().regex(/^[a-f0-9]{64}$/)), denials: z.array(denialSchema).max(12), ledger: z.record(label, rowSchema),
});
type PlanStep = z.infer<typeof stepSchema>;
type Row = z.infer<typeof rowSchema>;
type Checkpoint = z.infer<typeof checkpointSchema>;

function executionOrder(steps: PlanStep[]): PlanStep[] {
  const byId = new Map(steps.map(step => [step.id, step]));
  if (byId.size !== steps.length || !steps.some(s => s.required)) throw Error("Supply distinct step IDs and at least one required acceptance check.");
  const complete = new Set<string>(), active = new Set<string>(), ordered: PlanStep[] = [];
  function visit(step: PlanStep): void {
    if (complete.has(step.id)) return;
    if (active.has(step.id)) throw Error("A recovery plan cannot have cyclic prerequisites.");
    active.add(step.id);
    for (const id of step.after) {
      const previous = byId.get(id);
      if (!previous) throw Error("Unknown recovery prerequisite.");
      visit(previous);
    }
    active.delete(step.id); complete.add(step.id); ordered.push(step);
  }
  for (const step of steps) visit(step);
  return ordered;
}

const retryableReads = new Set(["origin_unavailable", "dns_propagating", "dns_parent_unavailable", "dns_resolver_unavailable", "dns_recursive_not_visible",
  "tunnel_no_active_connector", "tunnel_observation_unavailable", "tunnel_connector_unconfirmed", "ssh_handshake_unconfirmed",
  "browser_session_unavailable", "browser_observation_unavailable", "observation_unavailable"]);

const needsReconciliation = new Set(["browser_session_refresh_required", "browser_navigation_required",
  "browser_independent_receipt_required", "target_not_yet_bound_to_goal"]);

function evidenceLayer(step: PlanStep, source: string, code: string): string {
  if (source === "coordination") return "local_goal_writer";
  if (source === "dependency") return "dependency";
  if (step.action.kind === "external_transfer") return "external_host";
  if (code.includes("policy_denied")) return "reach_policy";
  if (code.includes("enrolled") || code.includes("unregistered") || code.includes("registry_") || code.endsWith("target_changed")) return "target_enrollment";
  if (step.action.kind.startsWith("browser_")) return "browser_session";
  if (step.action.kind === "infra_origin_health") return "origin_service";
  if (step.action.kind === "infra_dns_delegation") return "dns";
  if (step.action.kind === "infra_ssh_trust") return "ssh_trust";
  return "tunnel";
}

function followUp(outcome: GoalObservation, source: string): string {
  if (source === "coordination") return "retry_the_same_goal_on_the_original_connector";
  if (source === "dependency") return "verify_prerequisites_first";
  if (source === "host_report") return "respect_scope_and_continue_other_steps";
  if (source === "unobserved") return "inspect_external_receipt_without_replaying_transfer";
  if (outcome.state === "verified") return "use_current_evidence";
  if (needsReconciliation.has(outcome.code)) return "use_the_original_connector_to_reconcile_the_enrolled_step";
  if (outcome.code === "browser_setting_changed_after_verified_goal") return "confirm_new_intent_before_reapplying_a_changed_setting";
  if (outcome.code === "browser_target_not_enrolled") return "inspect_the_existing_approved_session_with_control_discover_or_control_observe";
  if (outcome.code === "browser_target_changed" || outcome.code === "infra_target_changed") return "confirm_the_enrolled_target_before_starting_a_new_goal";
  if (["infra_target_unregistered", "infra_probe_unregistered", "infra_target_registry_unavailable"].includes(outcome.code)) return "inspect_existing_authorized_evidence_for_this_target";
  if (outcome.code === "ssh_pin_required" || outcome.code === "ssh_pin_mismatch") return "confirm_the_exact_host_key_with_a_trusted_operator";
  if (outcome.state === "needs_user") return "restore_the_required_login_in_the_same_profile";
  if (outcome.state === "blocked") return "respect_the_scoped_boundary";
  if (retryableReads.has(outcome.code)) return "recheck_the_same_scope";
  return "inspect_the_exact_target_before_changing_state";
}

async function assertAdmission(policy: WorkspacePolicy, auth: VerifiedRequestAuth): Promise<void> {
  if (!policy.policyCurrent) throw new PolicyDenied("POLICY_CHANGED", "Reload the current device policy before resuming.");
  if (!policy.enabled) throw new PolicyDenied("SCOPED_POLICY_REQUIRED", "Goal recovery requires an explicit local policy to protect operator settings.");
  if (!(await auth.checkCurrentGrant?.().catch(() => false))) throw Error("Current grant could not be verified. Reconnect the original authorized account.");
}

export function registerGoalReconciliation(server: McpServer, config: AppConfig, services: McpServices,
  policy: WorkspacePolicy, auth?: VerifiedRequestAuth): void {
  const execute = async (args: z.infer<typeof input>, readOnly: boolean) => {
    const node = services.nodeIdentity?.id;
    if (!node || !auth?.uploadCheckpointScope) throw Error("Recovery requires a stable node and an authenticated grant.");
    await assertAdmission(policy, auth);
    if (args.expectedNodeId && args.expectedNodeId !== node) return {
      status: "wrong_node", operation: readOnly ? "reach_goal_check" : "reach_goal_reconcile", observedNodeId: node, expectedNodeId: args.expectedNodeId,
      nextAction: "select_the_original_connector_for_the_expected_node", steps: [], humanSteps: [],
    };
    if (args.steps) executionOrder(args.steps);
    const checkpoint = new RecoveryCheckpoint(config.reachStateDirectory, auth.uploadCheckpointScope, node, args.goalId);
    const run = async () => {
      await assertAdmission(policy, auth);
      const existing = await checkpoint.read();
      if (!existing && !args.steps) throw Error("No recovery plan under this device and authorization.");
      const record: Checkpoint = existing === null
        ? { version: 1, steps: args.steps!, bindings: {}, denials: [], ledger: {} }
        : checkpointSchema.parse(existing);
      if (args.steps && JSON.stringify(args.steps) !== JSON.stringify(record.steps)) throw Error("The supplied plan differs from this goal's approved scope.");
      const ordered = executionOrder(record.steps);
      for (const denial of args.reportedDenials ?? []) {
        if (!record.steps.some(s => s.id === denial.stepId && s.action.kind === "external_transfer")) throw Error("An external transfer denial applies only to its declared transfer.");
        if (!record.denials.some(old => old.stepId === denial.stepId)) record.denials.push(denial);
      }
      // Make scope and external boundaries durable before inspecting any step or requesting a side effect.
      if (!readOnly) await checkpoint.write(record);
      const current = new Map<string, GoalObservation>();
      const inspectStep = async (step: PlanStep) => {
        await assertAdmission(policy, auth);
        let outcome: GoalObservation;
        let source: "reach_observation" | "host_report" | "dependency" | "unobserved" | "coordination";
        const prerequisites = step.after.filter(id => current.get(id)?.state !== "verified");
        if (prerequisites.length) {
          outcome = { state: "pending", code: "prerequisite_unverified" };
          source = "dependency";
        } else if (step.action.kind === "external_transfer") {
          const denial = record.denials.find(d => d.stepId === step.id);
          outcome = denial ? { state: "blocked", code: denial.reason } : { state: "pending", code: "external_outcome_unobserved" };
          source = denial ? "host_report" : "unobserved";
        } else {
          const action = step.action;
          const bindTarget = async (digest: string): Promise<boolean> => {
            await assertAdmission(policy, auth);
            if (!/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid target identity");
            if (record.bindings[step.id]) return record.bindings[step.id] === digest;
            if (readOnly) return false;
            record.bindings[step.id] = digest;
            await checkpoint.write(record);
            return true;
          };
          source = "reach_observation";
          try {
            const isBrowser = action.kind === "browser_observe" || action.kind === "browser_apply";
            if (readOnly && !record.bindings[step.id]) {
              outcome = {state:"pending",code:"target_not_yet_bound_to_goal"};
            } else if (isBrowser && readOnly) {
              outcome = await inspectBrowserGoalReadOnly(action, services, policy, config.reachStateDirectory,
                () => assertAdmission(policy, auth), record.bindings[step.id]);
            } else if (isBrowser) {
              let alreadyVerified = false;
              const inspect = () => inspectBrowserGoal(action, services, policy, async (recipe: string, effect: string) => {
                if (record.ledger[step.id]?.lastSuccessAt) {
                  alreadyVerified = true;
                  return false;
                }
                if (!(await bindTarget(recipe)) || !/^[a-f0-9]{64}$/.test(effect)) return false;
                await assertAdmission(policy, auth);
                return checkpoint.claimEffect(["browser_apply", effect]);
              }, config.reachStateDirectory, () => assertAdmission(policy, auth), bindTarget,
              async effect => {
                await assertAdmission(policy, auth);
                await checkpoint.settleEffect(["browser_apply", effect]);
              });
              outcome = action.kind === "browser_apply" ? await checkpoint.browserSave(inspect) : await inspect();
              if (alreadyVerified && outcome.state !== "verified") {
                outcome = {state:"pending", code:"browser_setting_changed_after_verified_goal"};
              }
            } else {
              outcome = await inspectInfraGoal(action, services, policy, config.reachStateDirectory, undefined, bindTarget);
            }
            outcome = observation.parse(outcome);
          } catch (error) {
            if (error instanceof GoalWriterBusy) {
              source = "coordination";
              outcome = {state:"pending", code:"goal_writer_busy"};
            } else {
              outcome = error instanceof PolicyDenied ? { state: "blocked", code: "device_policy_denied" }
                : { state: "pending", code: "observation_unavailable" };
            }
          }
        }
        const timestamp = new Date().toISOString();
        let row: Row | undefined = record.ledger[step.id];
        if (source === "reach_observation" && !readOnly) {
          row = {
            lastObservedAt: timestamp, last: outcome, attempts: (row?.attempts ?? 0) + 1,
            lastSuccessAt: outcome.state === "verified" ? timestamp : row?.lastSuccessAt ?? null,
            lastFailureAt: outcome.state === "verified" ? row?.lastFailureAt ?? null : timestamp,
          };
          record.ledger[step.id] = row;
          await checkpoint.write(record);
        }
        current.set(step.id, outcome);
        return { id: step.id, operation: step.action.kind, required: step.required, ...outcome, source, layer: evidenceLayer(step, source, outcome.code), observedAt: source === "reach_observation" ? timestamp : null,
          retryable: source === "coordination" || retryableReads.has(outcome.code), nextAction: followUp(outcome, source), prerequisites, scopeId: checkpoint.hash([step.action, record.bindings[step.id] ?? null]), ledger: row ?? null };
      };
      const byId = new Map<string, Awaited<ReturnType<typeof inspectStep>>>();
      for (const step of ordered) byId.set(step.id, await inspectStep(step));
      // All independent work gets a first turn before a transient read gets a second one.
      // Never replay a dispatched save to recover an uncertain response.
      const retryUntil = Date.now() + 3000;
      for (const step of ordered) {
        const last = byId.get(step.id)!;
        const newlyEligible = last.source === "dependency" && step.after.every(id => current.get(id)?.state === "verified");
        const retry = last.retryable && step.action.kind !== "browser_apply" && Date.now() < retryUntil;
        if (newlyEligible || retry) byId.set(step.id, await inspectStep(step));
      }
      const results = [...byId.values()];
      await assertAdmission(policy, auth);
      const required = results.filter(s => s.required);
      const necessary = new Set(required.filter(s => s.state !== "verified").map(s => s.id));
      for (const step of [...ordered].reverse()) {
        if (necessary.has(step.id)) for (const dep of step.after) necessary.add(dep);
      }
      const needed = results.filter(s => necessary.has(s.id));
      const intervention = needed.filter(s => s.state === "needs_user")
        .map(s => ({ stepId: s.id, reason: s.code, action: s.nextAction }));
      // One follow-up observation can clear a transient dependency. A persistent outage must not mask a separate login indefinitely.
      const hasRecoverableWork = needed.some(s => s.retryable && s.operation !== "browser_apply" && (s.ledger?.attempts ?? 0) < 2);
      const humanSteps = hasRecoverableWork ? [] : intervention;
      const writerNeeded = readOnly && needed.some(s => needsReconciliation.has(s.code));
      const resumeTool = writerNeeded || record.steps.some(s => s.action.kind === "browser_apply") ? "reach_goal_reconcile" : "reach_goal_check";
      return { goalId: args.goalId, nodeId: node,
        resume: { tool: resumeTool, arguments: { goalId: args.goalId, expectedNodeId: node }, connector: "reuse_the_original_host_connector" },
        scope: "declared_required_checks",
        status: required.every(s => s.state === "verified") ? "verified" : "incomplete",
        verifiedRequired: required.filter(s => s.state === "verified").length, totalRequired: required.length,
        humanSteps, deferredHumanSteps: hasRecoverableWork ? intervention : [], steps: results };
    };
    if (readOnly) return checkpoint.inspect(run);
    try {
      return await checkpoint.update(Boolean(args.steps), run);
    } catch (error) {
      if (!(error instanceof GoalWriterBusy)) throw error;
      await assertAdmission(policy, auth);
      // A concurrent writer may have kept a first plan or a new denial from being recorded.
      // Retain those arguments in this receipt; the idempotent entry point validates them on retry.
      return {goalId: args.goalId, nodeId: node, status: "incomplete", code: "goal_writer_busy", retryable: true,
        nextAction: "retry_the_same_goal_on_the_original_connector",
        resume: {tool: "reach_goal_reconcile", arguments: {...args, expectedNodeId: node}, connector: "reuse_the_original_host_connector"},
        steps: [], humanSteps: []};
    }
  };
  server.registerTool("reach_goal_reconcile", {
    title: "Run and verify the available steps of a scoped goal",
    description: "Run every independently eligible typed check in dependency order. A browser_apply step is an explicit authorized save. Check for the desired state before saving and verify afterward. External transfer refusals affect only that operation. Keep the returned resume descriptor with the host connector that issued it. Call the tool named by that descriptor on the same connector with expectedNodeId. reach_goal_status is for local job goals. Inspect affected steps before reporting an outage, completion or need for user action. A verified result covers only declared required checks.",
    inputSchema: input,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, args => runAuditedTool(services.fileService.audit, "reach_goal_reconcile", () => execute(args, false)));
  server.registerTool("reach_goal_check", {
    title: "Check an existing scoped goal without changing it",
    description: "Read one existing goal on its original device and grant. Check current read-only evidence and report pending or needed actions. The tool cannot create a plan, navigate, save settings, transfer files or change the goal ledger. Preserve its returned resume descriptor and the host connector that issued it.",
    inputSchema: input.pick({goalId:true, expectedNodeId:true}),
    annotations: {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:true},
  }, args => runAuditedTool(services.fileService.audit, "reach_goal_check", () => execute(args, true)));
}
