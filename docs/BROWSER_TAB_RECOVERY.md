# Partial browser tab results

A failed or unresponsive tab must not hide other usable tabs. The source preview returns healthy tabs and explicit failure information from `browser_list_tabs`. It does not restart Chrome, close a tab, change a profile, or repeat a browser action.

## Contents

- [Read the result](#read-the-result) — distinguish healthy, unavailable and tracked tabs.
- [Continue safely](#continue-safely) — work on verified independent targets.
- [Failure codes](#failure-codes) — classify each unavailable tab.
- [Implementation and limits](#implementation-and-limits) — bounded reads and compatibility.
- [Verification](#verification) — reproduce the isolated tests.

<br />

## Read the result

The existing `tabs` array remains. Additional fields tell the caller whether the inventory is complete.

```json
{
  "tabs": [
    {
      "id": "tab-1",
      "title": "Healthy fixture",
      "url": "https://example.test/healthy",
      "origin": "https://example.test"
    }
  ],
  "unavailable": [
    {
      "id": "tab-2",
      "url": "https://example.test/other",
      "origin": "https://example.test",
      "code": "TAB_CRASHED"
    }
  ],
  "complete": false,
  "connected": true,
  "trackedTabs": 2,
  "observedAt": "2026-12-03T12:17:21.692Z"
}
```

- `tabs` contains successfully observed rows.
- `unavailable` contains tracked tabs that could not be safely observed.
- `complete: false` means a missing target is unproven. An empty partial list does not mean an empty browser.
- `connected` reports whether the same browser connection remained available at the end of the observation.
- `trackedTabs` counts the captured inventory, including unavailable tabs. The existing status tool labels its count with `tabCountKind: "tracked"`.
- `observedAt` records the observation time. A list is a snapshot; recheck the target and account before any effect.

Unavailable rows contain fixed codes, not raw Playwright exceptions. Their optional URLs omit query strings and fragments. Unknown or changed document identity omits URL and origin. Healthy rows keep the existing URL contract.

<br />

## Continue safely

An agent can continue reading a verified healthy tab by its explicit ID. A direct read of an unavailable tab returns `TAB_UNAVAILABLE`.

Target selection must preserve uncertainty. Control workflows do not infer a unique target if an unavailable tab has the expected origin or an unknown identity. Goal recovery leaves the affected action pending if an unavailable tab may have its enrolled source or destination URL. A reliably unrelated tab does not stop an independent approved action.

The partial result does not authorize a new session, a different account, or a wider project scope. Do not reload, close or recreate a tab merely to make enumeration pass. Check the actual outcome before retrying a click or submission.

<br />

## Failure codes

| Code | Meaning |
| --- | --- |
| `TAB_CRASHED` | Playwright reported a renderer crash. |
| `TAB_CLOSED` | The page closed during observation. |
| `TAB_TITLE_TIMEOUT` | The title did not return within its observation deadline. |
| `TAB_CHANGED` | The document changed while its metadata was being observed or assembled. |
| `BROWSER_DISCONNECTED` | The observed browser connection was lost. |
| `TAB_OBSERVATION_FAILED` | A page observation failed for another reason. |

A code describes the observation. It does not establish why the operating system or browser failed.

<br />

## Implementation and limits

Each tab observation has one 1.5-second deadline. It reads the title through Playwright's utility context and the same page's main context in parallel. A valid result from either context can recover metadata when the other context is unavailable. Both reads use the same browser connection and perform no navigation or input.

Each context retains at most one unresolved request per page. Concurrent and repeated observations share that request's bounded result. A timeout does not start another request in that context. When the underlying request settles, that context can make a fresh observation. An old document's pending request cannot supply a title for the new document or prevent the other context from observing it.

The deadline applies to title observation, not initial browser connection establishment. Back, forward and reload operations first wait for DOMContentLoaded within their existing 15-second navigation budget, then start the separate title observation. Playwright does not expose cancellation for these reads. If neither context returns valid metadata, the tab stays unavailable. Two permanently unresolved reads remain cached; an authorized connection or page recovery may still be necessary.

The adapter accepts only string titles. Main-context results must also report the same document URL. Each read carries its starting navigation revision. The adapter checks that revision, closure, crash and connection state before publishing each row and the combined inventory. This prevents an old document title from being paired with a new URL and catches a row that changes while another tab is still being read. A title is tab metadata; it is not evidence of account identity, a saved setting, or goal completion.

For TypeScript callers, `BrowserPort.listTabs()` still returns `BrowserTab[]` on a complete observation. An incomplete observation throws `BrowserTabEnumerationError` with structured data. Call `observeBrowserTabs()` when the caller can handle partial results. An unchanged caller receives an explicit failure instead of silently treating an incomplete list as complete.

Newly owned Chrome processes use Playwright's default `--disable-back-forward-cache` flag so history navigation uses supported lifecycle events. Existing managed processes retain their recorded launch arguments. Reconnection accepts only the exact legacy or current recipe and still requires its process identity and recorded command hash to match. This preserves a running legacy session; it does not repair that session's existing back/forward-cache behavior.

This source change does not update an installed Reach process. It also does not change host permission prompts, website authentication, browser shutdown behavior, or managed-job lifetime.

<br />

## Verification

Run the repository tests from `apps/reach-node`:

```bash
npm ci
npx vitest run --maxWorkers=1 test/browser-tab-isolation.integration.test.ts
npx vitest run --maxWorkers=1 test/browser-tab-crash.integration.test.ts
npx vitest run --maxWorkers=1 test/goal-browser-recovery.integration.test.ts
npm run typecheck
```

The isolation suite covers 16 tracked pages with one failure, complete and empty results, concurrent and repeated timeout reads, closure, crash, disconnect, navigation races, sanitized failures, and independent target selection. It also checks one stalled context with a working alternative, two stalled contexts sharing one deadline, stale requests from a previous document, and invalid main-context results.

The real Chrome test runs on macOS. It creates its own profile, loopback site and synthetic authenticated session. One recovery check holds only the utility title API pending while the real main-context read returns the title. It checks the same document, Chrome process and network request counts, releases the injected stall, then deliberately crashes one renderer with CDP. It verifies a usable authenticated healthy tab, the same Chrome process, no repeated fixture network operation, repeated partial observations, and cleanup of its own browser. It never attaches to the user's existing Chrome. Optional `KORA_TAB_QA_DIR` retains JSON evidence and a screenshot in a new test-owned directory.

The goal suite separately checks that uncertain target identity stays pending and that an unrelated unavailable page does not prevent one approved operation. These tests do not prove recovery of existing production sessions or actual Chrome behavior on Windows and Linux.


Before pushing a candidate, run the full existing checks: `npm run check` from the repository root, then `npm run check:ci` from `apps/reach-node`. The focused commands above cover this feature; they do not replace the full checks. Hosted CI on the new commit is a separate gate. A local pass does not establish that another runtime or operating system passed.
