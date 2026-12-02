import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import type { AppConfig } from "./config.js";
import { admitHostExecution, canReadExecutionDetails, executionScopeSchema } from "./workspace-policy.js";
import { FileService } from "./file-service.js";
import { ProcessManager } from "./process-manager.js";
import { runScript } from "./script-runner.js";
import { runAuditedTool, runTool } from "./tool-result.js";

const fullAccessAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};


function accessPrefix(fileService: FileService): string {
  if (fileService.policy?.mode === "full") {
    return "Full Computer Access is active. Host access is limited only by the service account OS permissions; Reach private control state remains excluded from direct file tools. ";
  }
  if (fileService.policy?.mode === "restricted") return "Restricted workspace policy applies. ";
  return "";
}

export function processResult(result: Awaited<ReturnType<ProcessManager["read"]>>, files: FileService): Record<string, unknown> {
  if (!canReadExecutionDetails(files.policy, result.cwd)) return {
    sessionId: result.sessionId, running: result.running, completed: !result.running, exitCode: result.exitCode,
    startedAt: result.startedAt, endedAt: result.endedAt, contentAccess: "withheld",
  };
  return {
    ...result,
    completed: !result.running,
  };
}

export function registerExecTools(
  server: McpServer,
  config: AppConfig,
  processManager: ProcessManager,
  fileService: FileService,
  exposeHostExecution = fileService.policy?.allowExecution ?? true,
): void {
  const registerExecution = exposeHostExecution ? server.registerTool.bind(server) : undefined;
  const hostAuthority = fileService.policy?.restricted
    ? "The starting directory must be admitted. The enabled process runs with the service account's host permissions; Reach does not isolate its filesystem or network. "
    : "The enabled process runs with the service account's host permissions, including filesystem and network access. ";
  const environmentSchema = z
    .record(z.string(), z.string())
    .optional()
    .describe("Environment variables added to the child process. Protected noninteractive Git authentication defaults are applied after these values.");

  registerExecution?.(
    "exec_command",
    {
      title: "Execute command",
      description:
        hostAuthority + "Run a shell command with noninteractive Git authentication defaults. These defaults are not an OS sandbox and do not constrain explicitly invoked GUI programs. Use reach_auth_preflight before repository authentication. Returns output immediately when complete or a process session ID when still running.",
      inputSchema: {
        executionScope: executionScopeSchema.optional(),
        cmd: z.string().min(1).describe("Shell command or script to execute."),
        workdir: z
          .string()
          .optional()
          .describe(`Working directory. Relative paths resolve from ${config.defaultCwd}.`),
        shell: z
          .string()
          .optional()
          .describe(`Shell executable. Defaults to ${config.defaultShell}.`),
        login: z
          .boolean()
          .default(true)
          .describe("Use login-shell semantics (-lc) instead of -c."),
        env: environmentSchema,
        stdin: z.string().optional().describe("Initial text written to stdin after spawn."),
        timeoutMs: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Maximum runtime in milliseconds. Zero means no timeout."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .default(10_000)
          .describe("How long to wait for output before returning a running session."),
        maxOutputBytes: z
          .number()
          .int()
          .min(16 * 1024)
          .max(config.maxOutputBytes)
          .default(config.maxOutputBytes)
          .describe("Maximum output bytes returned by this call."),
      },
      annotations: fullAccessAnnotations,
    },
    async ({
      executionScope,
      cmd,
      workdir,
      shell,
      login,
      env,
      stdin,
      timeoutMs,
      yieldTimeMs,
      maxOutputBytes,
    }) =>
      runAuditedTool(fileService.audit, "exec_command", async () => {
        admitHostExecution(fileService.policy, executionScope);
        const cwd = fileService.resolve(".", workdir);
        const executable = shell || config.defaultShell;
        const sessionId = processManager.start({
          executable,
          args: [login ? "-lc" : "-c", cmd],
          commandForDisplay: cmd,
          cwd,
          env,
          timeoutMs,
          stdin,
        });
        await processManager.waitForExit(sessionId, yieldTimeMs);
        const result = await processManager.read(sessionId, {
          maxOutputBytes,
        });
        return processResult(result, fileService);
      }),
  );

  registerExecution?.(
    "run_script",
    {
      title: "Run script",
      description:
        hostAuthority + "Write a supplied script to a temporary executable file and run it with Bash, sh, Node.js, Python, or an arbitrary interpreter.",
      inputSchema: {
        executionScope: executionScopeSchema.optional(),
        runtime: z
          .enum(["bash", "sh", "node", "python", "custom"])
          .default("bash")
          .describe("Script runtime. Use custom with interpreter for any other runtime."),
        script: z.string().describe("Complete script source."),
        workdir: z
          .string()
          .optional()
          .describe(`Working directory. Relative paths resolve from ${config.defaultCwd}.`),
        args: z.array(z.string()).default([]).describe("Arguments passed after the script path."),
        env: environmentSchema,
        interpreter: z
          .string()
          .optional()
          .describe("Interpreter executable override. Required for runtime=custom."),
        interpreterArgs: z
          .array(z.string())
          .default([])
          .describe("Arguments placed before the temporary script path."),
        stdin: z.string().optional().describe("Initial text written to the script stdin."),
        timeoutMs: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Maximum runtime in milliseconds. Zero means no timeout."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .default(10_000),
        maxOutputBytes: z
          .number()
          .int()
          .min(16 * 1024)
          .max(config.maxOutputBytes)
          .default(config.maxOutputBytes),
        keepScript: z
          .boolean()
          .default(false)
          .describe("Keep the temporary script after the process exits and return its path."),
      },
      annotations: fullAccessAnnotations,
    },
    async ({
      executionScope,
      runtime,
      script,
      workdir,
      args,
      env,
      interpreter,
      interpreterArgs,
      stdin,
      timeoutMs,
      yieldTimeMs,
      maxOutputBytes,
      keepScript,
    }) =>
      runAuditedTool(fileService.audit, "run_script", async () => {
        admitHostExecution(fileService.policy, executionScope);
        const result = await runScript(processManager, {
          runtime,
          script,
          cwd: fileService.resolve(".", workdir),
          args,
          env,
          interpreter,
          interpreterArgs,
          stdin,
          timeoutMs,
          yieldTimeMs,
          maxOutputBytes,
          keepScript,
        });
        return processResult(result, fileService);
      }),
  );

  registerExecution?.(
    "write_stdin",
    {
      title: "Write to process stdin",
      description:
        accessPrefix(fileService) + "Write text to an existing process session, optionally close stdin, then return new output.",
      inputSchema: {
        executionScope: executionScopeSchema.optional(),
        sessionId: z.string().uuid(),
        chars: z.string().default(""),
        closeStdin: z.boolean().default(false),
        afterSeq: z.number().int().min(0).default(0),
        yieldTimeMs: z.number().int().min(0).max(300_000).default(250),
        maxOutputBytes: z
          .number()
          .int()
          .min(16 * 1024)
          .max(config.maxOutputBytes)
          .default(config.maxOutputBytes),
      },
      annotations: fullAccessAnnotations,
    },
    async ({ executionScope, sessionId, chars, closeStdin, afterSeq, yieldTimeMs, maxOutputBytes }) =>
      runAuditedTool(fileService.audit, "write_stdin", async () => {
        admitHostExecution(fileService.policy, executionScope);
        fileService.resolve(processManager.workingDirectory(sessionId));
        await processManager.write(sessionId, chars, closeStdin);
        if (closeStdin) {
          await processManager.waitForExit(sessionId, yieldTimeMs);
        }
        const result = await processManager.read(sessionId, {
          afterSeq,
          waitMs: closeStdin ? 0 : yieldTimeMs,
          maxOutputBytes,
        });
        return processResult(result, fileService);
      }),
  );

  server.registerTool(
    "read_process",
    {
      title: "Read process output",
      description:
        accessPrefix(fileService) + "Poll a managed process for output and terminal state. Pass the previous nextSeq as afterSeq to receive only newer output.",
      inputSchema: {
        sessionId: z.string().uuid(),
        afterSeq: z.number().int().min(0).default(0),
        waitMs: z.number().int().min(0).max(300_000).default(1000),
        maxOutputBytes: z
          .number()
          .int()
          .min(16 * 1024)
          .max(config.maxOutputBytes)
          .default(config.maxOutputBytes),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId, afterSeq, waitMs, maxOutputBytes }) =>
      runTool(async () =>
        processResult(
          await processManager.read(sessionId, {
            afterSeq,
            waitMs,
            maxOutputBytes,
          }),
          fileService,
        ),
      ),
  );

  server.registerTool(
    "terminate_process",
    {
      title: "Terminate process",
      description:
        accessPrefix(fileService) + "Send a signal to a managed process tree. SIGTERM escalates to SIGKILL after graceMs if necessary.",
      inputSchema: {
        sessionId: z.string().uuid(),
        signal: z.enum(["SIGINT", "SIGTERM", "SIGKILL"]).default("SIGTERM"),
        graceMs: z.number().int().min(0).max(60_000).default(3000),
      },
      annotations: fullAccessAnnotations,
    },
    async ({ sessionId, signal, graceMs }) =>
      runAuditedTool(fileService.audit, "terminate_process", async () =>
        processResult(await processManager.terminate(sessionId, signal, graceMs), fileService),
      ),
  );

  server.registerTool(
    "list_processes",
    {
      title: "List managed processes",
      description: "List running and recently completed process sessions.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => runTool(() => ({ processes: processManager.list().map(session =>
      canReadExecutionDetails(fileService.policy, session.cwd) ? session : {
        sessionId: session.sessionId, running: session.running, startedAt: session.startedAt,
        endedAt: session.endedAt, exitCode: session.exitCode, contentAccess: "withheld",
      }) })),
  );
}
