import { ControlError } from "./control-errors.js";
import type { BrowserPort, BrowserTabObservation } from "./ports/browser-port.js";

// Keep listTabs() strict for older consumers that cannot represent partial lists.
export class BrowserTabEnumerationError extends ControlError {
  constructor(readonly observation: BrowserTabObservation) {
    super("BROWSER_TABS_INCOMPLETE",
      "Some tabs could not be observed. Continue work on verified independent tabs; do not infer that a missing target is absent.",
      { observation });
  }
}

export async function observeBrowserTabs(browser: Pick<BrowserPort, "listTabs">): Promise<BrowserTabObservation> {
  try {
    const tabs = await browser.listTabs();
    return { tabs, unavailable: [], complete: true, connected: true, trackedTabs: tabs.length, observedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof BrowserTabEnumerationError) return error.observation;
    throw error;
  }
}
