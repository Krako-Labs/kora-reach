# KR-AUTH-001 execution guard: design and verification record

**Status: implemented and verified in isolated fixtures on five actual devices; complete KR-AUTH-001 acceptance remains open.**

This record covers the shared subprocess environment guard and its packaging. It does not certify the separate typed authentication preflight, credential policy, failure ledger, deployment, or fleet restart behavior.

Base revision: `ef498cbd15919064dc1fbdbb96916a686ba2ccb3`

Branch: `fix/noninteractive-authentication-001`

Local evidence date: 2026-12-03 KST

## Problem and observed evidence

The existing ProcessManager, detached Console runner, and CLI runner inherited authentication settings without a common noninteractive default. This explains a possible route to an interactive helper. It does not identify the project or command responsible for the reported MacBook Pro incident.

An isolated local HTTP server returned 401. Its only configured credential helper and askpass program wrote harmless marker files and exited. With `GIT_TERMINAL_PROMPT=0` alone, real Git invoked both programs. No real Keychain, provider, token, or remote repository was involved.

The same fixture through the new guard failed promptly with an authentication error and invoked neither program. The suite exercises the actual ProcessManager, detached runner and CLI subprocess boundaries.

## Selected implementation

Reuse Git and OpenSSH. Add one plain ESM function, `buildNonInteractiveEnvironment(base, overrides)`, with a TypeScript declaration.

Apply it immediately before spawning a child in:
- `apps/reach-node/src/process-manager.ts`
- `apps/reach-node/src/reach-runner.mjs`
- `src/core.js`

The function:
- Merges inherited and request environments, then applies the authentication defaults last.
- Resets inherited Git credential helpers and configured askpass per command.
- Uses fixed legacy `GIT_CONFIG_PARAMETERS` as well as modern count/key/value settings. The legacy form is needed for Git 2.25 on Ubuntu 20.04. No caller values enter the legacy quoting.
- Disables terminal prompts, SSH askpass, GCM interactive/GUI prompts and inherited Git/GCM traces.
- Uses pinned OpenSSH with no user configuration, no agent, no Keychain, no PKCS11/security-key provider and only ordinary default identity files.
- Preserves strict host-key verification. It does not accept or add unknown host keys.
- Keeps intentional process stdin and existing long-job deadlines.

No Git global configuration, Keychain permission, user token, SSH private key or workspace policy is changed. There is no request parameter that grants interactive mode.

## Boundaries and compatibility costs

This is an environment guard for implicit authentication behavior. Arbitrary shell commands can replace environment settings, supply explicit Git configuration, invoke a helper directly, use a different program, or open a browser. This guard is not a command sandbox.

`GH_PROMPT_DISABLED` controls prompts supported by GitHub CLI. It does not certify all GitHub CLI credential-store behavior as GUI-free.

The default Git SSH profile ignores configuration aliases, custom identity paths, agents and hardware keys. Existing routes that depend on these features can fail. Such routes need an explicit, owner-approved noninteractive profile; they must not silently restore unknown helpers.

This slice does not impose a universal authentication deadline on arbitrary shell processes. Typed authentication probes must use their own bounded process runner. The existing interactive stdin API remains available for deliberate application input.

## gStack use and review status

The installed gStack router and `gstack-plan-devex-review` guidance were read. The actual installed command ran:

```text
gstack-skill-start --skill plan-devex-review --model gpt-6-astra
SESSION_ID: 94364-1796243332-6eba6951
SESSION_KIND: interactive
TELEMETRY: off
```

Optional upgrade and telemetry prompts were not acted on. No consent was fabricated. The user's existing autonomous implementation instructions supplied the scope and persona: an AI coding agent performing an owner's already authorized task.

The installed skill references `sections/review-sections.md`, which was absent at the advertised location. The inlined eight-pass criteria and the available DX reference were used for the scoped assessment below. This is not a completed formal gStack plan-review pass. No clean review-log entry was created.

No outside provider was invoked in this slice. The parent supplied an existing expired-authentication limitation. Missing outside coverage remains missing.

| Review lens | Finding and action |
|---|---|
| Getting started | No new dependency or credential enrollment is added. Distribution must carry the shared runtime source and copied server asset. |
| API design | One environment builder serves all three boundaries. A request environment cannot enable interactive authentication. |
| Errors and recovery | Native Git failure remains nonzero. Generic command errors are not promoted to typed authentication policy decisions here. Typed preflight and ledger remain separate required work. |
| Documentation | State the environment-only boundary and changed SSH/helper defaults. Do not claim zero GUI prompts for arbitrary commands. |
| Upgrade | Command-local changes preserve the owner's ordinary Git configuration. Legacy Git needs the fixed parameters fallback. Actual Git 2.25.1 field verification passed within the isolated fixture scope below. |
| Tooling | Node built-ins and existing Git/OpenSSH are sufficient. The field script shares the same real-Git fixture used by the test suite. |
| Ecosystem | Reuse existing Git/OpenSSH authentication mechanisms. Do not add a credential store or provider proxy. |
| Measurement | Record host, OS, architecture, Git/Node versions, source hashes and exact observed results. Local repository push is not GitHub write-permission evidence. |

### Error-path review

| Path | Observed result | Remaining obligation |
|---|---|---|
| Local 401, helper configured | Git exit 128; helper/askpass suppressed with guard | Typed tool supplies classification and safe recovery guidance. |
| Request environment tries to enable prompts | Guard applies last; no helper invocation | Raw shell override remains outside this contract. |
| Legacy count variables absent | Fixed parameters suppress helper/askpass on M1 and actual Git 2.25.1 | This verifies the isolated fixture, not every credential provider. |
| Missing or stale packaged guard | Packaging fails before publishing a candidate | Full release/CI/deployment evidence belongs to the parent. |

No scores are assigned to unmeasured onboarding time or full-product DX.

## Verification evidence

Commands executed against the working source:
- Final `vitest run --maxWorkers=1 test/auth-execution.test.ts`: 9/9 passed, including real deadline and detached-pipe cleanup fixtures.
- Existing ProcessManager stdin/timeout suite: 6/6 passed with the same frozen guard source.
- `node --test test/package-linux-preview.test.js test/package-source-identity.test.js`: 18/18 passed.
- `npm pack --dry-run --json --ignore-scripts --offline`: CLI package includes `src/core.js` and `apps/reach-node/src/auth-execution.js`.
- `node scripts/auth-acceptance.mjs`: passed on MSM2-1, macOS arm64, Node 26.7.0, Apple Git 2.50.1.
- `git diff --check`: passed.

The portable acceptance script verifies the RED/ GREEN behavior, the legacy configuration path, local OpenSSH configuration parsing with `ssh -G`, and clone/fetch/pull/push against an isolated local bare repository. It verifies the final object ID. All generated repository/helper fixtures were removed, and each field launcher observed its temporary root empty before removing it. Copied source/report artifacts were archived separately for KM.

The first test draft failed because the askpass fixture was not an executable and because Git's `credential.interactive=false` uses a different error message. The fixture was corrected and rerun. These were not reported as product passes.

A concurrent whole-project typecheck initially failed in the separately owned `auth-failure-store.ts` at an optional call. That failure was sent to its writer. This record does not claim a complete project typecheck/build pass.

Frozen field inputs:
- `apps/reach-node/src/auth-execution.js`: `1f2b8cefa2e84d77823c837b1849170eeec55ee5b92acb3b1a42ad78931cde27`
- `scripts/auth-acceptance.mjs`: `76a8dd964bbfda80f7cdc5a2844e39d6ab79ef540fdcf96f4802dedcdfc3f76d`

## Actual device acceptance and retained failures

Final field execution ran on 2026-12-03 between 05:45:52 and 05:45:58 KST. Every device checked both input SHA256 values before execution and confirmed unchanged bytes afterward.

| Device | Platform | Node | Git | Final isolated acceptance |
|---|---|---|---|---|
| MacBook Pro M3 Max | macOS arm64 | 26.7.0 | 2.55.0 | Passed |
| MSM2-1 | macOS arm64 | 26.7.0 | Apple Git 2.50.1 | Passed |
| MSM2-2 | macOS arm64 | 26.7.0 | Apple Git 2.50.1 | Passed |
| Ubuntu physical server | Ubuntu 20.04.6 x64, NVIDIA device present | 22.16.0 | 2.25.1 | Passed |
| Lima ARM64 VM | Ubuntu 24.04.5 arm64, Apple Virtualization | 24.22.1 | 2.43.0 | Passed |

Each final run observed both harmless helper markers in RED. GREEN and the legacy configuration case reached the local 401 challenge, failed without prompting, and invoked neither helper. OpenSSH accepted the strict profile through local `ssh -G`. Local clone, fetch, pull, push and final object-ID equality passed. Natural process close and process-group disappearance were verified. No authentication service or external repository was contacted by these fixtures.

Windows was not tested by this subtask. This is actual-device fixture evidence, not installed-service, restart, reboot, or real GitHub permission certification.

Earlier failed attempts remain part of the evidence:
- With script `77b4e9a6...`, Ubuntu 2.25.1 did not find the fixture's nonstandard config filename through `GIT_CONFIG_GLOBAL`. Default helper lookup returned exit 1 with no configured helper; explicit `--file` lookup found only the harmless test helper. RED therefore failed and GREEN was not run. The fixture now uses its isolated `HOME/.gitconfig`.
- The same version's ARM64 RED run invoked both helpers but returned cleanup-unverified. A separate observation saw the owned process group present immediately after natural close and absent 83 ms later. The process scan did not observe a live or zombie group member. The record does not claim a zombie or orphan cause. The fixture now observes group disappearance passively for at most 500 ms within its original bound; it sends no late signal.
- Independent static review found the earlier runner could send a delayed group signal after leader exit and wait on inherited output indefinitely. The correction tracks exit and natural close, bounds settlement, and reports unverified cleanup. An actual self-expiring detached pipe-holder regression verifies this negative result and separately observes the child's exit.
- Script `bcc176b6...` passed on all four remote hosts. A final static review identified wall-clock rollback risk in the passive observation loop. The final `76a8dd96...` version uses `performance.now()` for every elapsed/deadline comparison and was rerun on all five devices.

The complete sanitized JSON includes each attempt, diagnostic, timestamp, host identity, process ID, source hash, exit status and cleanup result. Its private artifact name is `KR-AUTH-001-acceptance-evidence-20261203T0546KST.json`; the parent owns KM ingestion. The historical macOS popup's originating project and command remain unidentified.

## GSTACK REVIEW REPORT

| Review | Runs | Status | Findings |
|---|---:|---|---|
| Installed plan-devex skill invocation | 1 | Executed | Scoped criteria applied; complete formal workflow not certified. |
| Guard behavior | 1 final focused suite | 9/9 passed within stated fixture scope | Three actual spawn boundaries plus bounded cleanup cases covered. |
| Packaging | 1 focused suite | Passed | Missing/stale server guard and CLI runtime inclusion covered. |
| Outside coverage | 0 | Not run | No outside clean result. |
| Actual-device isolated fixtures | 5 final runs | Passed | MacBook Pro, MSM2-1, MSM2-2, physical Ubuntu and Lima ARM64; earlier failures retained. |
| Full product and deployment acceptance | 0 in this record | Open | Parent-owned integration, deployment, restart/reboot and real auth-route evidence remain required. |

**VERDICT:** The execution-guard slice and five-device isolated acceptance are ready for the parent's final independent review. Complete KR-AUTH-001 is not cleared by this record.

**UNRESOLVED DECISIONS:**
- No new user decision is needed for the authorized guard work. Full-product acceptance remains unverified; record actual fleet, deployment, restart and authentication-route evidence separately.
