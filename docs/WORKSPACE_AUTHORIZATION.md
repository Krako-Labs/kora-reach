# Workspace authorization

Approve a project once, keep that approval on the device, and inspect the actual reason when an operation cannot run.

Reach keeps project authorization separate from the conversation and the MCP connection. Changing chats or reconnecting does not create a new workspace policy.

## Contents

- [Approve a project](#approve-a-project) — one local owner command.
- [Find the blocking layer](#find-the-blocking-layer) — inspect the connected device.
- [Revoke or replace a project](#revoke-or-replace-a-project) — retain a change history.
- [What persists](#what-persists) — reconnects, restarts and removable volumes.
- [Upgrade safely](#upgrade-safely) — preserve authentication and current rights.
- [Execution limits](#execution-limits) — understand host-account commands.

<br />

## Approve a project

Use a build that includes the workspace policy manager. Run the command on the device that owns the project, from the Reach installation directory:

```sh
node scripts/workspace-policy.mjs grant --approve-path /absolute/path/to/project
```

The command adds that exact root and preserves the other approved roots. It reads the current revision, then commits only if that revision still matches. It does not enable host execution, change the OAuth connection, or approve a parent folder.

### Create a new project root

If the exact approved directory does not exist, create and register it with one owner command:

```sh
node scripts/workspace-policy.mjs grant --approve-path /absolute/existing-parent/new-project --create-root
```

This opt-in command requires **macOS or Linux and Python 3**. The normal CLI and grants for existing directories do not need Python. The parent must already exist. Reach creates only the final directory, with private permissions, using a directory descriptor bound to that parent's identity. It never adds the parent to the approved data roots. Use ordinary admitted file operations to create subdirectories after the root is registered.

`--dry-run` checks the exact scope and parent without creating the directory or changing policy. `--create-root` rejects an existing unregistered directory; use normal `grant` for an existing directory that the owner has approved. It also rejects path spellings with traversal components. A missing interpreter fails before creation is attempted.

Creation and policy registration have separate durable receipts. If a verified directory was created but policy registration did not finish, a repeated command verifies its identity and resumes only registration. It preserves unrelated grants made in the meantime. An interrupted creation with an unknown outcome remains blocked; Reach does not delete, recreate, or grant an unverified directory. Inspect its receipt with:

```sh
node scripts/workspace-policy.mjs status --approve-path /absolute/existing-parent/new-project
```

The result distinguishes `prepared`, `created`, and `registered`. A recorded registration does not prove current MCP or OS access. After revocation, the old creation receipt cannot restore the grant. A fresh owner-authorized normal grant is required. Project move, rename, delete, and automatic resolution of an uncertain creation remain outside this command.

If an agent is operating the owner account under an explicit instruction to approve that exact project, it can perform the supported workflow. It should reuse that instruction instead of asking again. A normal MCP connection alone is not owner approval.

Use `--state-dir /absolute/installation/state` for a nondefault installation. Linux installations commonly use `~/.local/share/kora-reach-linux`; pass the expanded absolute path. Use `--policy-file /absolute/policy.json` when the policy lives elsewhere. Do not select another installation's policy just because it is reachable.

Inspect the saved configuration and history:

```sh
node scripts/workspace-policy.mjs status
node scripts/workspace-policy.mjs history --limit 10
```

For automation, supply `--expected-revision SHA256` from a fresh status result. A revision conflict requires another status check. The CLI does not overwrite a concurrent owner's change.

**Verify through the original MCP connection after granting access.** Ask Reach to run `reach_workspace_policy` with the intended `taskAccess`, then perform the actual file or command operation. A saved policy alone does not prove that the running service, mount or OS permits the operation.

<br />

## Find the blocking layer

`reach_workspace_policy` is an authenticated, read-only tool. It reports the applied and stored revisions, approved roots, root availability, device ID, service account and connection profile. Its principal identifier is an opaque correlation value, not a login credential or proof of a human identity.

`reach_preflight` can check up to eight independent actions. Use `includeWorkspacePolicy: true` when the approved paths are needed. Default preflight and public health do not expose the roots.

| Observation | Meaning | Next action |
| --- | --- | --- |
| `outside_workspace` | The requested path is outside the approved scope. | Use the owner workflow only for an already authorized exact scope. |
| `root_unavailable` | The approved directory or its volume is unavailable. | Inspect the mount; recheck the same root when it returns. Continue available roots. |
| `root_identity_changed` | The path identifies a different directory or volume. | Verify the replacement before an explicit owner rebind. |
| `root_identity_unverified` | The stored target identity cannot be established. | Inspect the identity record and volume. Do not assume it is the original target. |
| `POLICY_CHANGED` | The stored and accepted policy state differ or a managed transition is incomplete. | Inspect status and history; complete the supported recovery workflow. |
| `os_denied_cause_unverified` | The policy admitted the path, but an OS operation failed. | Distinguish POSIX permissions from macOS privacy controls before changing settings. |
| `path_not_found` | An admitted target is missing. | Check the intended name or mount. A missing file is not a workspace denial. |

A successful file check does not verify GitHub authentication, a website account, or another service. Check those operations separately. A network or authentication failure must retain its own cause.

The agent should not repeat a permanent denial without a relevant state change. It should continue independent admitted work, keep that work distinct from the blocked canonical task, and verify the real target before reporting completion.

A timed-out task access check is **unknown**, not an access denial or a successful operation. Reach runs these read-only filesystem observations in supervised child processes so a stalled open does not occupy the main server's filesystem worker pool. It bounds the number of probe children and retains an occupied slot until the child actually exits. Sending a termination signal alone does not prove cleanup.

This isolation covers the requested `taskAccess` observation. It does not turn ordinary file tools into cancellable operations or isolate every synchronous policy identity check. When a probe cannot finish, inspect the reported layer and continue other approved work. Recheck the affected target after a relevant mount, OS, policy or connection state change.

| Diagnostic result | Safe next step |
| --- | --- |
| `probe_timeout_or_error` | Keep the operation unverified. Inspect the specific OS, mount or runtime condition before checking the same target again. |
| `probe_still_running` | Wait for verified probe cleanup. Continue another approved task; do not add more probes for that target. |
| `probe_capacity_exceeded` or `probe_queue_timeout` | Continue independent work and recheck when probe capacity is available. This is not a new permission request. |
| `probe_service_closing` | Resume after the service is running and the original connection works. |
| `probe_start_failed`, `probe_output_rejected` or `probe_context_unverified` | Inspect the installed runtime and policy. Do not trust a missing or invalid probe result. |
| `authorization_unverified` | Verify the current connection grant before continuing this observation. Do not infer a workspace denial. |

If an existing MCP client does not list the new diagnostic tools after an upgrade, use the installed owner's read-only `status` command through an already authorized local execution path. Keep the current connection and saved approvals. Tool-list absence alone does not establish a server outage. The CLI reports stored policy; verify the running build and actual tool behavior separately.



<br />

## Revoke or replace a project

Remove an exact grant:

```sh
node scripts/workspace-policy.mjs revoke --approve-path /absolute/path/to/project
```

The next new tool or job admission uses the updated scope. Further guarded stdin/control also rechecks access. Already-started host-account processes retain their OS authority; inspect and stop those processes separately when required. Revocation does not act as a kernel sandbox.

A broader approved ancestor can still authorize a child after its separate grant is removed. The CLI reports that remaining coverage. Revoke the broader scope only when the owner intends that wider change.

If the owner intentionally replaced a directory or volume, explicitly rebind its identity:

```sh
node scripts/workspace-policy.mjs rebind --approve-path /absolute/path/to/project
```

An interrupted commit remains blocked. `status` identifies a pending revision. `recover --approve-path /the/original/approved/path` completes only the already recorded transition. It cannot invent another scope.

Policy records and the current revision pointer are private, owner-controlled files. Ordinary MCP file tools cannot edit the policy, its history, credentials or the service launcher. There is no remote MCP grant tool.

<br />

## What persists

Managed approval is stored on the device. It does not depend on an open conversation, an in-memory MCP session, or a particular AI provider. The runtime accepts only complete managed revisions and rechecks them at tool admission.

An unavailable approved root does not block another available root. A supported volume identity lets Reach recognize the same approved target after reconnect. Directory identity, canonical path and the recorded volume identity must still match. A different volume at the same path does not inherit approval.

When a filesystem cannot provide a stable volume identity, Reach reports that limit. It does not claim that a changed device number proves either a valid reconnect or an attack.

A normal Reach process restart leaves its managed Chrome and profile open. The next browser operation can reconnect to that same Chrome after checking the private ownership record, process identity, loopback listener and browser ID. An explicit browser stop closes only the verified owned process. Chrome started by an older build without this record is not adopted automatically; select the existing session explicitly. A host reboot stops Chrome. Website login persistence after a browser or host restart still depends on that website.

A host reboot also depends on OS login, disk unlocking, service startup and mount order. Persistent approval does not remove FileVault or another OS authentication requirement. Real reboot and removable-volume acceptance results belong in the deployment evidence; process tests alone do not establish those results.

<br />

## Upgrade safely

Install the new runtime before the first managed policy change. Managed v2 policies add revision metadata that older strict parsers do not accept.

1. Stage a source-identified package and verify it in isolation.
2. Preserve the existing policy, OAuth state, node ID, endpoint and browser profile.
3. At a suitable maintenance point, activate the selected Reach service with its current policy unchanged.
4. Verify the original connection and the exact running build.
5. Reuse the saved project scope. If the owner requested a missing scope, apply only that exact grant. Verify real work through the original connection.

Before the first managed grant, an old-binary rollback can retain the unchanged legacy policy. After managed approval is activated, every upgrade or rollback must use a runtime that understands managed policy. **Do not restore an old policy or OAuth snapshot to make an old binary start.** That can restore revoked rights or lose refreshed credentials.

<br />

## Execution limits

Approved roots govern direct file access and the starting directory of enabled host commands. Each admitted root has the existing collective read/write behavior. This version does not provide independent per-root read-only or execute-only settings.

Host execution is a separate node-wide choice. When enabled, a command runs with the service account's filesystem and network authority. Reach rejects `workspace_only` execution requests because it does not provide that OS isolation.

The owner CLI validates private, owner-controlled policy files and uses revision checks, durable writes and a change history. A same-UID process already authorized to execute arbitrary host commands has OS account authority. A UID check cannot prove that a human personally typed a command.
