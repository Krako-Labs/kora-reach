# KR-PERM-002: persistent workspace authorization

Branch: fix/persistent-workspace-authorization-002
Status: implementation in progress. Plan binding for gStack review.
Scope: official local owner policy management, precise diagnostics, durable project admission, and verified deployment.

## Problem and evidence

An installed node has a restricted policy containing only its default workspace. The requested project is outside that root. Its HTTP version is a contract number, while the packaged build manifest identifies an older source commit. Existing reviewed PRs were not installed on that node. The denial is not evidence that the OS, the volume, or GitHub rejected access.

The current runtime also validates every root on each access and remembers root identity only in memory. A missing unrelated volume can therefore stop valid work. Restarting the service recreates identity pins. Manual policy changes invalidate the node until restart.

## Reuse and decisions

Keep the existing v1/v2 policy, file service, task-specific preflight, audit, OAuth state and node identity. Reuse Node filesystem primitives and macOS volume metadata. Do not add a policy server, account backend, generic agent framework or OS sandbox.

The local owner CLI grants and revokes exact roots using explicit approval paths, expected policy revisions and atomic writes. A managed v2 policy has an optional unique revision. Immutable private records preserve root identities and change history. New runtime reads old policies; older runtimes cannot read revision metadata, so deploy before activating managed permissions.

Every approved root retains the existing collective direct-file read/write and starting-directory admission. The separately enabled shell runs with the OS account's authority. This is not project-confined execution. Owner UID checks are not proof that a human is physically at the terminal.

Only validated owner-managed revisions can refresh live. Arbitrary edits fail closed. Revocation applies to the next new tool/job admission and further guarded stdin/control. Already-started host-account processes keep their OS authority; revocation does not stop their system calls. Report active processes and keep the supported Stop path usable. A missing or replaced root blocks that root. Other approved roots remain usable. Normal reconnection requires the same proven directory/volume identity. A replacement needs an explicit owner rebind.

## Implementation checklist

- [ ] Add local owner CLI status, grant, revoke, rebind and history with private file validation, revision CAS, atomic publication and immutable audit.
- [ ] Preserve existing rights, credentials, endpoint and node identity.
- [ ] Validate requested roots independently; preserve managed root identity through reload and restart.
- [ ] Add authenticated read-only workspace diagnostics with applied/stored policy, roots, device, principal evidence and connection profile.
- [ ] Extend action-specific preflight and structured errors with the observed denial layer and bounded recovery action.
- [ ] Distinguish unverified POSIX/TCC causes, volume availability, auth and network errors. Never infer a cause from generic EPERM alone.
- [ ] Ensure policies cannot be changed by ordinary MCP file tools or a new remote grant tool.
- [ ] Restore the same owned managed Chrome after a Reach restart, with durable profile/process/port identity checks and no arbitrary port discovery. A three-process isolated replay confirmed the existing disconnect defect; verify no repeated login or site write.
- [ ] Add real HTTP tests for grant/revoke/restart/new clients/independent roots and CAS/security failures.
- [ ] Preserve and rerun KR-GOAL-002's twelve regression cases and existing permission/transfer gates.
- [ ] Update owner workflow and README with clear supported behavior and limits.
- [ ] Package exact reviewed code, prove CI, retain rollback and deploy without regenerating credentials.
- [ ] Verify actual canonical list/read/write/execute, reconnect, scheduled execution, service restart, host reboot, external volume reconnection, revoke and unauthorized-path denial.
- [ ] Record evidence and unresolved gates in KM. Do not equate a fixture with a real host reboot or claim complete from a PR.

## Verification contract

Use actual gStack plan review, code review, test audit, isolated browser QA and independent verification. Record commands, source revisions, results and failures.

Grant a disposable root, make authenticated file and shell calls through the real HTTP server, reconnect clients, restart the actual process using the same state, then revoke and prove denial with the old token. Include policy corruption, symlink/replacement identity, independent missing root, concurrent CAS and credential-store preservation. Never weaken assertions or silently skip a failed gate.

Deploy only a reviewed package. Preserve the previous release and state. First deploy new code with the unchanged legacy policy and verify existing authentication; code-only rollback to the old runtime is available only in this phase. After managed policy activation, rollback requires a managed-policy-compatible runtime. Never restore an old policy or OAuth snapshot to make a legacy binary start. Inspect active jobs before service restart. Validate the exact narrow project on the target host. A reboot or physical volume remount must not interrupt unrelated active work. Unperformed field conditions remain unverified.

## External-state acceptance

The private KM sprint holds the actual machine paths, versions, approval scope and deployment evidence. The public source contains no device credentials or private application data. Ongoing independent application development must be preserved and reconciled before any production data change.
