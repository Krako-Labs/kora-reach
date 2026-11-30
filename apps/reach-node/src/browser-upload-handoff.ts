import { createHmac } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { VerifiedRequestAuth } from "./auth.js";
import type { AppConfig } from "./config.js";
import type { McpServices } from "./mcp-server.js";
import { durableExclusiveClaim, syncDirectory } from "./reach-durability.js";
import { runAuditedTool } from "./tool-result.js";
import { PolicyDenied, type WorkspacePolicy } from "./workspace-policy.js";

const scope = z.string().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/);
const destination = z.string().min(1).max(2048).refine(value => {
  if (!/^https:\/\//i.test(value) || !URL.canParse(value) || value.includes("#") || value.trim() !== value || /[\s\\]/u.test(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
}, "Use the actual external HTTPS action URL without credentials or a fragment.");
const file = z.strictObject({
  name: z.string().min(1).max(255).regex(/^[^/\\\u0000-\u001f\u007f]+$/)
    .refine(name => name !== "." && name !== "..", "Use a base filename."),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const intent = {
  destination: destination.describe("Exact HTTPS upload action including its draft path and meaningful query. Omit fragments, credentials and signed URLs."),
  browserSession: scope.describe("Stable host/browser-profile identifier. Reuse across retries."),
  accountScope: scope.describe("Stable site-account identifier confirmed in this browser session. Never provide credentials."),
  files: z.array(file).min(1).max(64).describe("Exact user-selected file basenames and SHA-256 digests, computed before requesting approval."),
};
const statusInput = z.strictObject(intent);
const input = z.strictObject({ mode: z.enum(["claim", "record_pending", "record_denial"]), ...intent });
type HandoffInput = z.infer<typeof statusInput> & { mode: z.infer<typeof input>["mode"] | "status" };

async function privateEntry(filename: string, directory = false): Promise<boolean> {
  let st;
  try { st = await lstat(filename); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if ((directory ? !st.isDirectory() : !st.isFile()) || (st.mode & 0o077) ||
      (process.geteuid && st.uid !== process.geteuid())) throw Error("Unsafe checkpoint state");
  return true;
}

export function registerBrowserUploadHandoff(
  server: McpServer, config: AppConfig, services: McpServices, policy: WorkspacePolicy, auth?: VerifiedRequestAuth,
): void {
  const reconcile = async (args: HandoffInput) => {
    if (!policy.policyCurrent) throw new PolicyDenied("POLICY_CHANGED", "Reload the current device policy before coordinating an upload.");
    const authority = auth?.uploadCheckpointScope;
    const node = services.nodeIdentity?.id;
    if (!authority || !node) return {
      status: "checkpoint_unavailable", requestHostHandoff: false, uploadVerified: false,
      next: "Use the existing browser host to inspect this request. The device or authorization scope could not be established.",
    };
    const namesAndHashes = [...new Set(args.files.map(item => JSON.stringify([item.name, item.sha256])))].sort();
    const checkpointId = createHmac("sha256", authority).update(JSON.stringify([
      "browser-upload/1", node, args.browserSession, args.accountScope, new URL(args.destination).href, namesAndHashes,
    ])).digest("hex");
    const directory = path.join(config.reachStateDirectory, "browser-uploads");
    const claimed = path.join(directory, checkpointId + ".claimed");
    const denied = path.join(directory, checkpointId + ".denied");
    const result = (status: string, next: string, requestHostHandoff = false) => ({
      checkpointId, status, requestHostHandoff, uploadVerified: false, next,
    });
    const stopped = () => result("external_denial_reported", "Respect the recorded denial. Do not request this upload again.");
    const pending = () => result("awaiting_external_receipt", "Inspect the original site for independent evidence matching this account, draft and file set. Once it confirms the attachments, continue the job immediately. A selection or consent click alone is insufficient. Do not repeat the handoff while its outcome is uncertain.");
    const unclaimed = () => result("unclaimed", "Check the browser for an existing prompt or attachment before claiming a new request.");
    try {
      if (args.mode === "status" && !(await privateEntry(directory, true))) return unclaimed();
      if (args.mode !== "status") {
        try { await mkdir(directory, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        await syncDirectory(config.reachStateDirectory);
      }
      if (!(await privateEntry(directory, true))) throw Error("Missing checkpoint directory");
      if (await privateEntry(denied)) return stopped();
      if (args.mode === "record_denial") {
        await durableExclusiveClaim(denied);
        return stopped();
      }
      if (args.mode === "status") return await privateEntry(claimed) ? pending() : unclaimed();
      // Reserve before replying. If the winning reply is lost, another caller must reconcile with the host.
      const first = await durableExclusiveClaim(claimed);
      if (await privateEntry(denied)) return stopped();
      if (!first || args.mode === "record_pending") return pending();
      return result("needs_external_request", "The original browser host may now request this exact upload once, using its own consent controls. If it may already be pending, reconcile there.", true);
    } catch {
      throw Error("The private upload checkpoint could not be confirmed. Inspect the original browser before any further upload request.");
    }
  };
  server.registerTool("browser_upload_status", {
    title: "Check a browser upload handoff",
    description: "Read Reach’s private checkpoint for this exact browser session, account, destination and file set. Use this for polling or reconciliation. No browser action, permission decision or upload receipt is inferred.",
    inputSchema: statusInput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, args => runAuditedTool(services.fileService.audit, "browser_upload_status", () => reconcile({ ...args, mode: "status" })));
  server.registerTool("browser_upload_handoff", {
    title: "Coordinate a browser host's file upload request",
    description: "Use only for an explicitly requested website upload. Check existing attachments and host prompts first. Claim once for a confirmed new request; use record_pending for an existing or uncertain request, and record_denial for a definite denial. Use browser_upload_status to reconcile. Reach never sends files, chooses browser permissions or certifies a site receipt.",
    inputSchema: input,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, args => runAuditedTool(services.fileService.audit, "browser_upload_handoff", () => reconcile(args)));
}
