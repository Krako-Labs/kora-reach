# Private browser handoff

Let the device owner sign in to one approved Reach browser tab, then continue the same task. Passwords and one-time codes stay in the owner page, outside the chat and MCP tool results.

This is an **opt-in source preview for managed Chrome on macOS**. It is not enabled by the installer or a normal upgrade. Existing personal Chrome attachments and cross-origin sign-in flows are not supported by this preview.

- [Use the handoff](#use-the-handoff) — sign in and return the same task.
- [Enable the preview](#enable-the-preview) — requirements for the device operator.
- [Recover a held task](#recover-a-held-task) — reconnect, expiry and restart behavior.
- [Boundaries](#boundaries) — what the preview protects and what remains outside it.
- [Verification](#verification) — automated acceptance and remaining device checks.

<br />

## Use the handoff

1. Create an authorized `control_begin` task. Its immutable plan must identify the managed Chrome session, exact site origin, expected post-login tab title, unique visible account marker and expected result.
2. Call `browser_owner_link` with that task's `jobId`, exact `tabId` and `session: "managed"`. The returned URL contains no credential and grants no control by itself.
3. Open the URL on your own device. Enter the Reach device owner approval key in that page. Keep it out of chat.
4. Select **Take control**. Reach checks that ongoing jobs, processes and unresolved control effects are idle before it admits private viewing or input.
5. Tap a field in the tab image. Enter text in the separate text box, then choose **Send text**. Buttons such as **Tab** and **Enter** operate only on the approved tab. Complete sign-in yourself.
6. Select **Return control to assistant**. Reach verifies the same browser instance, target tab, site, expected title and account marker. Ordinary agent requests remain held until that verification is durable.
7. Return to chat and continue the **same `jobId`** with `control_run`. Finishing the handoff does not click a task button or replay an earlier action.

Inputs are submitted once. If a response is lost, inspect the page before taking another action. Never automatically repeat a password, one-time code or submit click.

<br />

## Enable the preview

The device must already run the desktop Reach Node with a managed Chrome browser and owner approval key. The approval key must differ from the ordinary MCP bearer token. A public owner page requires the node's configured HTTPS origin. Plain HTTP is accepted only on loopback for local use and isolated tests.

Set `KRAKO_REACH_BROWSER_TAKEOVER_ENABLED=true` in the existing device service configuration. Build the candidate before starting it. Apply the service change only during an authorized maintenance window, after inspecting and preserving ongoing work. This document does not authorize stopping jobs or replacing a live browser profile.

The owner page uses an independent, HttpOnly, SameSite cookie and a session-bound CSRF proof. An MCP connection cannot use its normal bearer token to create an owner session. The URL can be shared as a task reference; the owner approval key cannot.

<br />

## Recover a held task

| Situation | Behavior and next action |
| --- | --- |
| Page reload or connection loss during an active lease | Sign in to the owner page and choose **Reconnect to current control**. The original five-minute limit remains in force. No input is replayed. |
| Switch to another app or browser tab | The owner page clears its displayed image and text. Use **Refresh view** when you return. |
| Stop, expiry, failed account verification or uncertain owner input | Reach keeps ordinary agent requests held. It does not infer that login succeeded. |
| Node restart during private control | The durable checkpoint holds agent access. A fresh owner session must verify the same browser target and account before release. A different browser instance or target does not satisfy that check. |
| Feature flag removed while a private checkpoint is unfinished or unreadable | Startup fails closed. Restore the feature and complete owner recovery. Removing the flag is not a way to clear the hold. |
| Wrong or unfinished login after blocking | Use already authorized direct access to the device to correct the exact tab, then choose **Verify after reconnect**. This preview does not silently renew an expired lease. |

An unresolved agent operation may also prevent the first handoff. A disconnected socket is not proof that the operation stopped. Inspect the reported work and complete recovery before opening a private interval.

<br />

## Boundaries

- During the private interval, the node rejects ordinary MCP, console, shell, browser, native-control and screenshot requests. Health checks and separately authenticated owner routes remain available.
- Private frames and entered text are not written into the takeover checkpoint, tool audit result or task receipt. The checkpoint stores the task and identity binding needed for recovery.
- A frame authorizes at most one input. Each input checks the current site, document generation and frame age. The page may change; refresh before further action.
- Only one exact managed browser target is shared. A display name such as `tab-1` is not sufficient proof of identity after a restart.
- The expected account marker must be unique and the page observation complete. An ambiguous marker, truncated observation, changed title or changed origin keeps the task held.
- Cross-origin redirects, including sign-in through a different identity-provider origin, require direct device login. This preview does not expand the authorized site automatically.
- Reach does not bypass website authentication, provider limits or CAPTCHA. It does not create an OS sandbox against independently running local software or a device administrator. Start only when unrelated capture or automation has been assessed by the owner.

<br />

## Verification

The automated suite covers the controller state machine, actual HTTP authentication and request fencing, stale replies in the owner page, isolated managed Chrome sign-in and continuation of the same control task. Synthetic credentials are used only in disposable fixtures.

```bash
cd apps/reach-node
npm run typecheck
npx vitest run --maxWorkers=1 test/browser-takeover-gate.test.ts test/browser-takeover-controller.test.ts test/browser-owner-http.test.ts test/browser-owner-client.test.js test/browser-owner-chrome.integration.test.ts
```

The Chrome acceptance test uses both desktop and narrow mobile viewports. A narrow Chrome viewport does not establish iPhone Safari compatibility. Real iPhone Safari, the intended real website and each device deployment require separate acceptance records before release claims.
