# Resume a partially blocked goal

Use `reach_goal_reconcile` when an authenticated Reach client needs to complete several independent, approved steps. One rejected operation can remain blocked while the same request checks a service or verifies a saved browser setting. Reach only reports a goal as verified when every required check has current evidence.

- [Start a goal](#start-a-goal) with clear acceptance checks.
- [Resume on the right device](#resume-on-the-right-device) after a new conversation or restart.
- [Interpret a partial result](#interpret-a-partial-result) before asking someone to intervene.
- [Enroll a target](GOAL_TARGETS.md) for repeated device checks and supported browser preferences.

<br />

## Start a goal

Use the intended host connector on a node with an explicit, current workspace policy. Read its device ID from authenticated `reach_preflight`. Give the goal a new UUID and keep it with the expected device ID. For a repeated workflow, an operator can enroll a target once on the device. The following tool arguments model an external transfer and an independent, already enrolled local health check. The external refusal in this example is reported by the calling host.

```json
{
  "goalId": "a93806e0-7f20-4733-b4c8-15c1fb4e5d4b",
  "steps": [
    {"id": "transfer", "action": {"kind": "external_transfer", "resourceId": "requested-item"}},
    {"id": "app", "action": {"kind": "infra_origin_health", "target": "example-site"}}
  ],
  "reportedDenials": [{"stepId": "transfer", "reason": "external_safety"}]
}
```

Both steps are required by default. When the target app is healthy, `app` verifies and `transfer` remains blocked. The overall result is `incomplete`. A diagnostic that is genuinely optional may use `"required": false`. To express a real prerequisite, add `"after": ["app"]` to the dependent step. State which evidence would prove the user's actual goal before choosing these flags.

<br />

## Resume on the right device

Save the response's `resume` descriptor **together with the host connector that returned it**. In the next conversation, use that connector, tool name, goal ID and expected node ID. Reach checks the device and the current authenticated grant, then rechecks live evidence. A wrong device returns `wrong_node` without starting a step. For live observations, `reach_goal_check` can read an existing goal without updating its checkpoint or changing a browser setting. A save or an active browser refresh uses `reach_goal_reconcile` under the current grant. Follow the returned next action when a passive check cannot establish the current session. The older `reach_goal_status` tool tracks existing local jobs.

The ledger records observation times and scope identifiers. The request's refusal report stays separate from device observations. A past success can identify where to look. A passive `browser_observe` result establishes which enrolled account and outcome markers are visible in that tab. For a browser save, Reach also requests the enrolled page again and checks the persisted value. A service login or end-user authorization requires its own acceptance check.

<br />

## Interpret a partial result

| Observation | Client action |
| --- | --- |
| One external operation was refused | Respect the refusal. Use the independent results from the same reconciliation. A confirmed refusal does not authorize another transport for the same material. |
| The browser page or account has changed | Inspect the original connector and profile. Require the expected account and target before using a stored route. A login prompt confirmed on that page may require the user. |
| An admitted save has an uncertain outcome | Recheck its saved value and receipt. An ambiguous save remains pending. A retry cannot issue a competing write. |
| A tunnel is registered but the connector is offline | Keep the registration result. Leave connector health, origin health and end-user access as separate checks. |
| A required check still lacks evidence | Report its exact status. Scope any completion claim to the checks the device verified. Inspect the reported next action and required human steps. |

Browser preferences support a narrow, pre-enrolled form with an exact account, field, value and independent readback. Admin consoles with unsupported controls still need their own approved execution path. Reach cannot inspect a browser host's internal permission decisions or force a language model to use a connector. These results describe the local observations and actions that Reach actually performed.

<br />

## Run the incident regressions

From a source checkout on macOS with Chrome installed, build the node and run the focused suites. They use disposable local services and a separate browser profile.

```sh
cd apps/reach-node
npm ci --ignore-scripts
npm run build
npx --no-install vitest run --maxWorkers=1 \
  test/goal-reconcile.integration.test.ts \
  test/goal-checkpoint-writer.test.ts \
  test/goal-browser-recovery.integration.test.ts \
  test/goal-infra-recovery.test.ts \
  test/goal-infra-gated.integration.test.ts
```

| Scenarios | What the tests check |
| --- | --- |
| T01–T04 | A new client resumes the same account. A fresh check observes a later login. A replaced document and a link outside the viewport can be handled in the enrolled session. |
| T05, T11 | OpenSSH checks the enrolled host key. Revoked access stays revoked. Only required human steps appear after independent work runs. |
| T06, T07, T09 | An external transfer refusal leaves an independent setting available. The test counts the actual saves. Missing connector and origin evidence keep a dependent publish action pending. |
| T08, T12 | The health check uses the expected service and port. Parent and recursive DNS observations distinguish a wrong delegation from delayed visibility. |
| T10 | Concurrent clients, a retry and an uncertain result cannot duplicate a save. A later intentional change has its own verification. |

The checkpoint suite also tests competing writers and unrelated local listeners. The setting and publication endpoints are local fixtures. The tunnel provider returns recorded-format test data. SSH and DNS checks use local protocol peers. The SSH exchange requires a working local OpenSSH test server. Browser coverage runs on macOS. Check the runner's skip counts before reporting which scenarios ran.
