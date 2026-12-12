import type { GoalObservation } from "../goal-observation.js";
import type { GoalBrowserAction } from "../goal-browser-recovery.js";
export interface BrowserTab { id: string; title: string; url: string; origin: string; }
export interface BrowserElement { ref: string; role: string; name: string; tag: string; description?: string; filePicker?: true; }
export interface BrowserSnapshot { tabId: string; generation: number; origin: string; elements: BrowserElement[]; truncated: boolean; }
export interface BrowserStatus { running: boolean; connected: boolean; managed: boolean; profileDirectory?: string; tabs: number; tabCountKind?: "tracked"; }
export type BrowserTabFailureCode = "TAB_CRASHED" | "TAB_CLOSED" | "TAB_TITLE_TIMEOUT" | "TAB_CHANGED" | "BROWSER_DISCONNECTED" | "TAB_OBSERVATION_FAILED";
export interface UnavailableBrowserTab { id: string; url?: string; origin?: string; code: BrowserTabFailureCode; }
export interface BrowserTabObservation {
  tabs: BrowserTab[]; unavailable: UnavailableBrowserTab[]; complete: boolean;
  connected: boolean; trackedTabs: number; observedAt: string;
}

export interface BrowserPort {
  /** Owner-only transport. Never register these methods as ordinary MCP tools. */
  /** Opaque SHA-256 of the attested managed profile, browser generation and exact CDP target. */
  ownerIdentity?(tabId: string): Promise<string>;
  ownerView?(tabId: string, expectedOrigin: string): Promise<{ data: string; mimeType: "image/png"; width: number; height: number; frameId: string }>;
  ownerInput?(tabId: string, expectedOrigin: string, input: { frameId: string; action: "click" | "text" | "key" | "scroll"; x?: number; y?: number; text?: string; key?: string; deltaY?: number }): Promise<void>;
  observeGoalPage?(tabId: string, action: GoalBrowserAction): Promise<GoalObservation>;
  reconcileGoalPage?(tabId: string, action: GoalBrowserAction, claim: () => Promise<boolean>, authorize: (network?: boolean) => Promise<void>): Promise<GoalObservation>;
  managedPid?(): number | undefined;
  start(): Promise<BrowserStatus>;
  status(): Promise<BrowserStatus>;
  stop(terminateManagedBrowser: boolean): Promise<BrowserStatus>;
  close(): Promise<void>;
  listTabs(): Promise<BrowserTab[]>;
  getTab(tabId: string): Promise<BrowserTab>;
  snapshot(tabId: string, maxElements: number): Promise<BrowserSnapshot>;
  checkSelection(tabId: string, ref: string, expectedValue: string, expectedOrigin?: string, expectedDocumentUrl?: string): Promise<Record<string, unknown>>;
  captureDownload?(tabId: string, ref: string, origin: string, destination: string, sha256?: string, containsText?:string, guard?: {title:string;name:string}): Promise<void>;
  screenshot(tabId: string): Promise<{ data: string; mimeType: "image/png" }>;
  navigate(tabId: string, url: string, expectedOrigin?: string): Promise<BrowserTab>;
  act(tabId: string, ref: string, action: "click" | "fill" | "press" | "select" | "get_text" | "get_attribute", value?: string, expectedOrigin?: string, guard?: {title:string;name:string}): Promise<Record<string, unknown>>;
  waitFor(tabId: string, options: { ref?: string; text?: string; state?: "visible" | "hidden"; timeoutMs: number }): Promise<Record<string, unknown>>;
  history(tabId: string, action: "back" | "forward" | "reload"): Promise<BrowserTab>;
  dialog(tabId: string, action: "accept" | "dismiss", promptText?: string): Promise<Record<string, unknown>>;
}
