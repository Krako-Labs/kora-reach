# Check access for one task

Call `reach_preflight` with the operation and exact path before reporting a file or shell access blocker. For several independent paths, pass up to eight operations as an array. Results follow the input order, so a denied path can remain pending while an admitted task proceeds. The default call still describes the node's configured capabilities. A successful HTTP request verifies that the node received the call. Each task observation covers one target at the time of the check.

- [Check one path](#check-one-path)
- [Verify a write](#verify-a-write)
- [Choose a shell scope](#choose-a-shell-scope)
- [Handle a policy change](#handle-a-policy-change)

## Check one path

```json
{"taskAccess":{"operation":"read_file","path":"reports/summary.md"}}
```

| Operation | Evidence |
| --- | --- |
| `read_file` | Opens a regular file and reads one byte or observes end of file. No file content is returned. |
| `list_directory` | Opens the directory and reads at most one entry. No entry name is returned. |
| `create_file` | Checks that the leaf is absent, checks parent write/search access and reports available filesystem bytes. Optional `requiredBytes` compares the requested size with the current free space. |
| `write_file` | Checks write access reported by the operating system for an existing regular file. |
| `shell_workdir` | Checks the requested execution scope, policy, directory type and OS search access without running a command. |

`observed` means the reported sample succeeded. `eligible` means a read-only check passed and the requested write or command still needs verification. `blocked` includes a reason. `unknown` identifies missing evidence. The response excludes target paths, names of directory entries and file contents. Effective service-account UID and GID are included when available. For OAuth, the request receipt reports that a registered client, the tools scope and token expiry were verified. A shared static bearer identifies the credential type. Neither method establishes a human identity. No client identifier or token is returned.

On `create_file`, supply `expectedVolumeRoot` when the output must land on a particular mounted directory. The check uses directory identity and filesystem device numbers. An absent path or an inconclusive same-device mount produces an unknown result; Reach cannot confirm an unplugged drive from a missing folder alone. Available space is a point-in-time observation. Concurrent writes and quotas can still prevent delivery.

## Verify a write

Call `reach_probe_workspace_write` with `{"directory":"reports/test-output"}` for an already authorized test directory. It creates one exclusive random file, writes and syncs a short marker, reads the marker back and deletes the file. It reports success after verified readback and cleanup. It does not modify the requested deliverable. Existing content, OS access and a mounted volume may change before the real operation.

## Choose a shell scope

| Operator configuration | Exposed host execution |
| --- | --- |
| Restricted file roots, execution disabled | File tools remain available. The node hides the five host execution tools and rejects cached calls to them. |
| Restricted file roots, execution explicitly enabled | The starting directory must be admitted. Commands run as the service account with ordinary host privileges. |
| Explicit full host access | Host commands run with the service account's privileges. |
| Legacy configuration without a policy file | Prior host access remains available and preflight labels the authority as legacy. |

The five tools are `exec_command`, `run_script`, `write_stdin`, `kora_local_task` and `reach_job_start`. When a task requires OS-level folder isolation, specify `executionScope: "workspace_only"`. This runtime rejects that scope before dispatch. An enabled host execution call can explicitly use `host_account`. Omission keeps existing operator-enabled behavior. File-only tasks can use admitted direct file tools.

## Handle a policy change

For configured policies, a changed, missing or unreadable policy file invalidates new admissions once observed. Preflight reports `policyCurrent: false` and new file/host actions return `POLICY_CHANGED`. A controlled node reload applies the operator's current configuration. Existing work is not automatically terminated. If host execution or the original workspace is no longer admitted, process and job views withhold command, path, output and artifact details. The original job ID and minimal status remain available so an authorized operator can stop a verified runner.

When a connection fails before the node receives the request, there is no target observation. Check the client transport and authentication response. An HTTP 401 alone cannot distinguish an expired token from another invalid credential. A denied OS operation can have several causes; Reach reports the observed denial without inferring which macOS privacy control caused it.
