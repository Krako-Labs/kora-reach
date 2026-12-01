import type { Page } from "playwright-core";
import type { GoalBrowserAction } from "../goal-browser-recovery.js";
import type { GoalObservation } from "../goal-observation.js";

type Mode = "inspect" | "navigate" | "apply" | "readback";
type Finding = "changed" | "login" | "account" | "ambiguous" | "missing" | "receipt" |
  "link_ready" | "form_ready" | "already_selected" | "sent" | "unsupported" | "unavailable";

// Runs as one observation in the selected document. Nothing from the page is
// returned except a closed status code. Never accept script or selectors as input.
async function checkPage({ action: a, mode }: { action: GoalBrowserAction; mode: Mode }): Promise<Finding> {
  const at = document.location.href;
  const target = a.kind === "browser_observe" && a.link ? a.link.destinationUrl : a.sourceUrl;
  if ((at !== target && at !== a.sourceUrl) || window !== window.top) return "changed";
  let tree: ParentNode = document;
  if (mode === "readback") {
    if (a.kind !== "browser_apply" || at !== a.sourceUrl) return "changed";
    try {
      const response = await fetch(a.sourceUrl, { method: "GET", mode: "same-origin", credentials: "same-origin",
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(3000) });
      if (!response.ok || response.url !== a.sourceUrl || !response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) return "unavailable";
      const reader = response.body?.getReader();
      if (!reader) return "unavailable";
      const decoder = new TextDecoder();
      let size = 0, html = "";
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 262144) { await reader.cancel(); return "unavailable"; }
        html += decoder.decode(part.value, { stream: true });
      }
      // Template contents stay inert: never render fetched pages, load resources,
      // execute page markup, or pass private HTML to the MCP client.
      const template = document.createElement("template");
      template.innerHTML = html + decoder.decode();
      tree = template.content;
      if (document.location.href !== at) return "changed";
    } catch { return "unavailable"; }
  }
  // Object methods keep the callback self-contained when the dev transpiler
  // preserves function names. Node-side helpers cannot run inside Chromium.
  const controls = {
    name(el: Element) {
      return (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "")
        .trim().replace(/\s+/g, " ");
    },
    visible(el: Element) {
      if (el.closest("[hidden],[aria-hidden=true]")) return false;
      if (tree !== document) return true;
      const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    },
    named(label: string): Element[] {
      return all.filter(el => controls.name(el) === label);
    },
  };
  const all = Array.from(tree.querySelectorAll("a[href],button,select,[role],[aria-label]")).filter(controls.visible);
  if (all.length > 1000) return "ambiguous";
  const accounts = controls.named(a.accountControl).length;
  const logins = a.loginControl ? controls.named(a.loginControl).length : 0;
  if (!accounts && logins === 1) return "login";
  if (accounts !== 1 || logins) return "account";
  const receipts = controls.named(a.expectedControl).length;
  if (receipts > 1) return "ambiguous";
  if (a.kind === "browser_observe") {
    if (at === target) return receipts === 1 ? "receipt" : "missing";
    if (!a.link || at !== a.sourceUrl) return "changed";
    const links = controls.named(a.link.name).filter(el => el.localName === "a");
    if (links.length !== 1) return "ambiguous";
    const link = links[0] as HTMLAnchorElement;
    if (link.href !== a.link.destinationUrl || new URL(link.href).origin !== location.origin ||
        link.hasAttribute("download") || (link.target && link.target !== "_self")) return "unsupported";
    if (mode !== "navigate") return "link_ready";
    location.assign(link.href);
    return "sent";
  }
  const fields = Array.from(tree.querySelectorAll("select")).filter(el => el.name === a.fieldName && controls.visible(el));
  if (fields.length !== 1) return "unsupported";
  const field = fields[0]!, form = field.form;
  if (tree.querySelector("base[href],base[target],script") || form?.querySelector("[onclick],[onchange],[onsubmit]") ||
      form?.hasAttribute("onsubmit") || !form || field.multiple || field.matches(":disabled") || !field.options.length ||
      /passw|token|secret|otp|credential|auth|approv|consent/i.test(field.name)) return "unsupported";
  const option = Array.from(field.options).filter(el => el.value === a.optionValue && !el.matches(":disabled"));
  if (option.length !== 1) return "unsupported";
  // Bind the optional save to one ordinary settings form. The form has a single
  // editable field and no file, credential, consent, hidden or alternate-submit controls.
  const save = controls.named(a.saveLabel).filter(el => el.localName === "button" && (el as HTMLButtonElement).form === form);
  if (save.length !== 1) return "unsupported";
  const button = save[0] as HTMLButtonElement;
  const actionPath = new URL(form.getAttribute("action") || a.sourceUrl, a.sourceUrl).href;
  if (tree === document && form.action !== a.submitUrl) return "unsupported";
  if (form.method.toLowerCase() !== "post" || actionPath !== a.submitUrl ||
      (form.target && form.target !== "_self") || field.form !== form || button.type !== "submit" ||
      /(?:consent|approv|authorize|oauth|log.?in|sign.?in|payment|delete)/i.test(new URL(actionPath).pathname) ||
      button.matches(":disabled,[formaction],[formmethod],[formtarget],[formenctype]") ||
      Array.from(form.elements).some(el => el !== field && el !== button)) return "unsupported";
  const selected = field.selectedOptions.length === 1 && field.value === a.optionValue;
  if (selected) return receipts === 1 ? "receipt" : "already_selected";
  if (mode !== "apply") return "form_ready";
  // Invoke the site's own button behavior and browser validation; no API fallback.
  // No separate change event is replayed because it may itself submit the form.
  field.value = a.optionValue;
  if (field.value !== a.optionValue || field.selectedOptions.length !== 1) return "unsupported";
  button.click();
  return "sent";
}

const pending = (code: string): GoalObservation => ({state:"pending", code});
function observation(finding: Finding): GoalObservation {
  switch (finding) {
    case "receipt": return {state:"verified", code:"browser_control_observed"};
    case "login": return {state:"needs_user", code:"browser_login_required"};
    case "account": return pending("browser_account_unverified");
    case "changed": return pending("browser_target_changed");
    case "unsupported": return pending("browser_action_unsupported");
    case "ambiguous": return pending("browser_ambiguous_evidence");
    default: return pending("browser_postcondition_unverified");
  }
}

// A separately authorized action may load one enrolled document. Filter every
// paused request until read-back, including the next hop after HTTP redirects.
async function guarded<T>(page: Page, documentUrl: string, submitUrl: string | undefined,
  authorize: (network?: boolean) => Promise<void>, work: () => Promise<T>): Promise<T> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const {frameTree} = await cdp.send("Page.getFrameTree");
    const origin = new URL(documentUrl).origin;
    let posted = false;
    cdp.on("Fetch.requestPaused", async event => {
      const {request,requestId,resourceType,frameId} = event;
      try {
        const documentRequest = resourceType === "Document";
        const ordinaryRead = (request.method === "GET" || request.method === "HEAD") &&
          new URL(request.url).origin === origin && (!documentRequest || (frameId === frameTree.frame.id && request.url === documentUrl));
        const submit = !posted && documentRequest && frameId === frameTree.frame.id && request.method === "POST" &&
          request.url === submitUrl && !event.redirectedRequestId;
        if (submit) posted = true;
        if (submit) await authorize(true);
        if (ordinaryRead || submit) await cdp.send("Fetch.continueRequest",{requestId});
        else await cdp.send("Fetch.failRequest",{requestId,errorReason:"BlockedByClient"});
      } catch {
        await cdp.send("Fetch.failRequest",{requestId,errorReason:"BlockedByClient"}).catch(() => {});
      }
    });
    await cdp.send("Fetch.enable",{patterns:[{requestStage:"Request"}]});
    return await work();
  } finally { await cdp.detach().catch(() => {}); }
}

type Probe = {action: GoalBrowserAction; mode: Mode};
export async function observeGoalPage(page: Page, action: GoalBrowserAction): Promise<GoalObservation> {
  const result = await page.evaluate<Finding,Probe>(checkPage,{action,mode:"inspect"});
  if (result === "link_ready") return pending("browser_navigation_required");
  if (result === "login") return pending("browser_session_refresh_required");
  return observation(result);
}

export async function reconcileGoalPage(page: Page, action: GoalBrowserAction, claim: () => Promise<boolean>,
  authorize: (network?: boolean) => Promise<void>): Promise<GoalObservation> {
  const read = (mode: Mode) => page.evaluate<Finding,Probe>(checkPage, {action, mode});

  async function refresh(expected: string, trigger: Finding): Promise<Finding> {
    await authorize(true);
    return guarded(page, expected, undefined, authorize, async () => {
      if (page.url() !== expected || await read("inspect") !== trigger) return read("inspect");
      await authorize(true);
      // Explicit GET instead of reload: a prior POST must never be resubmitted.
      const response = await page.goto(expected,{waitUntil:"domcontentloaded",timeout:3000});
      if (!response?.ok() || page.url() !== expected) return "unavailable";
      return read("inspect");
    });
  }

  let current = await read("inspect");
  if (current === "login" || current === "account") {
    // Someone may have signed in elsewhere in this same profile since the tab rendered.
    try { current = await refresh(page.url(),current); }
    catch { return pending("browser_account_refresh_unavailable"); }
  }
  if (action.kind === "browser_observe") {
    if (current !== "link_ready" || !action.link) return observation(current);
    const destination = action.link.destinationUrl;
    try {
      return await guarded(page,destination,undefined,authorize,async () => {
        await authorize(true);
        const sent = await read("navigate");
        if (sent !== "sent") return observation(sent);
        await page.waitForURL(destination,{waitUntil:"domcontentloaded",timeout:3000});
        return observation(await read("inspect"));
      });
    } catch { return pending("browser_navigation_unverified"); }
  }
  if (!["form_ready","already_selected","receipt"].includes(current)) return observation(current);
  await authorize(true);
  const before = await read("readback");
  if (before === "receipt") {
    if (current !== "receipt") current = await refresh(action.sourceUrl,current);
    if (current !== "receipt") return pending("browser_live_receipt_unverified");
    return {state:"verified",code:"browser_saved_setting_verified"};
  }
  if (before === "form_ready" && current !== "form_ready") current = await refresh(action.sourceUrl,current);
  if (before !== "form_ready" || current !== "form_ready") return observation(before);
  return guarded(page,action.sourceUrl,action.submitUrl,authorize,async () => {
    await authorize(true);
    if (!(await claim())) return pending("browser_save_awaiting_receipt");
    await authorize(true);
    try {
      const sent = await read("apply");
      if (sent !== "sent" && sent !== "receipt") return observation(sent);
    } catch { /* The page can be replaced during dispatch. Read the receipt only. */ }
    for (const delay of [50,150,400,800]) {
      await new Promise(resolve => setTimeout(resolve,delay));
      if (page.url() !== action.sourceUrl) continue;
      try {
        await authorize(true);
        if (await read("readback") === "receipt" && await read("inspect") === "receipt") {
          return {state:"verified",code:"browser_saved_setting_verified"};
        }
      } catch { /* A changing document is not evidence of success. */ }
    }
    return pending("browser_save_awaiting_receipt");
  });
}
