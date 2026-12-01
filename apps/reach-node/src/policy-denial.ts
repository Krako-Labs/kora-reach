import type { PolicyDenied } from "./workspace-policy.js";

/** Shared, path-free remediation for tool failures and action-specific preflight. */
export function policyDenialDetails(error: PolicyDenied): Record<string, unknown> {
  const common = {
    code: error.code, layer: "workspace_policy", retryable: false,
    ...(error.scopeReason ? { scopeReason: error.scopeReason } : {}),
    independentWork: "continue_separately_admitted_actions",
    diagnosticTool: "reach_workspace_policy",
  };
  if (error.code === "AUDIT_UNAVAILABLE") return {
    ...common, layer: "audit_storage", recheckAfter: "audit_storage_available",
    suggestedAction: "The owner policy is valid, but its audit record could not be written. Inspect and repair the local audit storage. Do not request another scope grant or reset credentials.",
  };
  if (error.code === "POLICY_CHANGED") return {
    ...common, recheckAfter: "validated_policy_applied",
    suggestedAction: "Inspect the applied and stored revisions. A complete owner-managed change can refresh automatically; an unrecorded change requires the supported owner workflow or a controlled reload. Preserve the existing connection and credentials.",
  };
  if (error.code === "SCOPED_POLICY_REQUIRED") return {
    ...common, recheckAfter: "owner_policy_configured",
    suggestedAction: "This node lacks an explicit policy needed to protect goal configuration. Inspect the requested capability through existing authorized tools. Do not infer a device outage.",
  };
  if (error.code === "WORKSPACE_ISOLATION_UNAVAILABLE") return {
    ...common, layer: "execution_runtime", recheckAfter: "isolated_runner_available",
    suggestedAction: "Use admitted direct file tools for file work. A host command cannot satisfy a workspace-isolation requirement.",
  };
  switch (error.scopeReason) {
    case "root_unavailable": return {
      ...common, recheckAfter: "approved_root_available",
      suggestedAction: "The approved root is unavailable. Inspect its mount or directory state. Recheck when the same approved target returns; continue work on other available roots.",
    };
    case "root_identity_changed": return {
      ...common, recheckAfter: "owner_rebind_verified",
      suggestedAction: "The path now identifies a different directory or volume. Do not transfer its approval automatically. The owner must verify the replacement and use the explicit rebind workflow.",
    };
    case "root_identity_unverified": return {
      ...common, recheckAfter: "root_identity_verified",
      suggestedAction: "The saved root identity cannot be verified. Inspect owner policy diagnostics and restore its valid record or volume identity before retrying.",
    };
    case "execution_disabled": return {
      ...common, recheckAfter: "owner_execution_policy_changed",
      suggestedAction: "Host-account execution is disabled. Use already admitted file operations where sufficient. Only the owner may enable host execution; workspace roots do not sandbox a shell.",
    };
    case "control_state": return {
      ...common, recheckAfter: "supported_management_interface_selected",
      suggestedAction: "Direct file tools cannot access Reach credentials or control state. Use the supported owner management or diagnostic interface for the intended administrative task.",
    };
    case "root_mutation": return {
      ...common, recheckAfter: "target_changed",
      suggestedAction: "Do not replace or remove an approved workspace root through file tools. Operate on permitted contents or use the explicit owner management workflow.",
    };
    default: return {
      ...common, recheckAfter: "owner_scope_or_target_changed",
      suggestedAction: "Inspect the effective roots with reach_workspace_policy. Use the local owner CLI only if the owner has already authorized this exact project; otherwise request only that missing scope. Do not bypass the denial with shell execution, and do not treat it as a host outage.",
    };
  }
}
