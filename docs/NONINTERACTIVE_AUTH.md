# Noninteractive authentication

KORA Reach's autonomous child processes use defensive Git authentication defaults. A typed preflight checks a project's GitHub read route without invoking ambient credential helpers.

**Source preview: KR-AUTH-001.** This page describes the implementation branch. It is not a claim that every installed device has been upgraded or that arbitrary shell programs cannot open a dialog.

## Contents

- [Start with preflight](#start-with-preflight) — identify the device, project and available route
- [What the default guard changes](#what-the-default-guard-changes) — child processes only
- [Failure and recovery](#failure-and-recovery) — suppress repeated authentication
- [Permission and transport boundaries](#permission-and-transport-boundaries) — preserve existing authorization
- [Verification](#verification) — actual behavior and remaining acceptance

<br />

## Start with preflight

Use `reach_auth_preflight` for the currently approved project before a GitHub authentication operation. Supply the project path, requested capability and task identifier. The response identifies the actual host and execution user, sanitized repository, selected route, read evidence, failure classification and whether owner action is needed.

A successful `git ls-remote` proves that this route read advertised refs at the recorded time. **It does not prove write permission.** An actual authorized write and independent remote-ref readback are required to verify writes. A dry run does not establish all server-side rules.

The first increment evaluates GitHub HTTPS with no credential helper, and a constrained SSH route using existing ordinary file identities and existing host trust. It does not discover credentials by calling Keychain, `gh auth token`, unknown helpers or unverified signing agents. GitHub CLI, GitHub App, explicitly reviewed helpers and other approved machines remain separate route integrations until their actual no-UI contract is implemented and tested.

<br />

## What the default guard changes

The same implementation runs at ordinary MCP process execution, detached Reach jobs and the local CLI's child-process boundary.

For the child process, it disables terminal and askpass prompting, resets the inherited Git credential-helper chain, applies Git Credential Manager's noninteractive setting and supplies strict batch-only SSH defaults for Git. Legacy Git configuration parameters support older Git installations that predate `GIT_CONFIG_COUNT`.

These are command-scoped environment values. Reach does not rewrite global Git settings, change Keychain access, delete credentials, create tokens, copy private keys or accept unknown SSH host keys.

A helper can open a GUI before Git asks its terminal. Therefore `GIT_TERMINAL_PROMPT=0` alone is insufficient. GitHub CLI can also read the macOS keyring even when terminal prompts are disabled. See [Git credential documentation](https://git-scm.com/docs/gitcredentials), [Git's prompt implementation](https://github.com/git/git/blob/master/prompt.c) and [GitHub CLI keyring notes](https://github.com/cli/cli/blob/trunk/docs/macos-keyring.md).

### Scope of the guard

**This is not an OS sandbox.** A permitted arbitrary shell command can explicitly replace environment variables, supply its own `git -c` options, call a helper by absolute path, run `gh`, `ssh` or `sudo` directly, or open a GUI. `GH_PROMPT_DISABLED=1` does not establish that `gh` can read its OS credential store without a dialog. The typed preflight constructs and bounds its own commands; the inherited defaults provide a narrower defense for general shell work.

The Git SSH default does not contact the agent, use Apple Keychain, evaluate user SSH configuration or accept changed trust. This can make a previously interactive or agent-only private route unavailable. The preflight reports that limitation instead of prompting. Existing ordinary shell stdin behavior and legitimate long-running jobs remain compatible; authentication probes have their own finite deadline.

An MCP environment field cannot enable Interactive Mode. A separate owner-approved interactive route must be explicitly designed and verified before it is offered. This increment does not add a self-authorizing interactive switch.

<br />

## Failure and recovery

The auth coordinator stores private metadata, never credentials. It coalesces concurrent preflights and preserves an explicit authentication denial across Reach restarts. Transient network failures use a bounded exponential backoff. Uncertain outcomes remain uncertain.

Errors are classified only when the evidence supports them: `AUTH_REQUIRED`, `AUTH_EXPIRED`, `AUTH_DENIED`, `AUTH_INTERACTIVE_REQUIRED`, `AUTH_PERMISSION_DENIED`, `AUTH_HELPER_TIMEOUT`, `SSH_HOST_KEY_MISMATCH` and `NETWORK_UNAVAILABLE`. Ambiguous failures use `AUTH_UNKNOWN`. HTTP401 does not automatically mean expired credentials, and SSH255 does not automatically mean denied repository access.

One blocked authentication route does not stop independent local work. A known denial does not authorize another account or device to bypass it. Before retrying a write whose response was lost, inspect the actual remote result.

### Local owner recovery

Use the active runtime's state directory and the failure key returned by preflight:

```sh
node scripts/auth-state.mjs status --state-dir /absolute/reach-state --failure-key FAILURE_KEY
node scripts/auth-state.mjs resume --state-dir /absolute/reach-state --failure-key FAILURE_KEY --expected-revision REVISION_FROM_STATUS
```

The owner can record a denial with `deny` and the same revision option. A stale revision is refused. These commands change retry metadata only. They do not grant project access, repair credentials, change host trust or establish working authentication.

The local account must own the private state directory. Same-account access does not prove human presence: an agent must not invoke `resume` to override a user's denial. No MCP tool exposes a reset.

This increment requires an explicit owner resume for all non-network failures. Automatic recovery from a verified credential-profile change remains open. Do not delete failure state merely to make a retry pass.

<br />

## Permission and transport boundaries

Current Workspace admission and request authorization are checked before execution. A revoked grant, denied project or changed root must not be bypassed through another transport.

SSH is one candidate. Its actual availability, repository rights and operation time matter. An agent socket, installed `gh`, remembered success or reachable TCP port is not proof of current repository permission. A preflight on one host is not proof of another host's credentials.

Audit records use fixed operation names and allowlisted metadata: task/request, host/user, project/repository identity, method/route, PID/PPID, attempts, classification and completion. Raw commands, environment values, credential protocol data, tokens and Keychain contents must not be added to authentication logs. Reused results retain the original child PID and observation time; the current request identity is separate. A cached receipt is not a fresh process observation.

<br />

## Verification

The regression suite uses real Git against an isolated loopback401 endpoint and a harmless marker helper. The control run demonstrates that terminal-prompt suppression alone still calls the helper. The guarded run must invoke neither helper nor askpass.

A dependency-free field script also runs clone, fetch, pull and push against an owned local bare repository. That verifies ordinary Git behavior, not authenticated private-repository writes.

Actual device identity, installed tool versions, remote reads/writes, visible UI observation, restart and reboot persistence are separate acceptance records. A process snapshot or mock success must not be reported as zero popups across all devices. Windows ACL/state support and offline hosts must remain explicit limitations until verified.

[Workspace authorization](WORKSPACE_AUTHORIZATION.md) · [Goal recovery](GOAL_RECOVERY.md)
