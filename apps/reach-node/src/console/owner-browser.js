const $ = id => document.getElementById(id);
let csrf = "", frame, takeoverId, busy = false, generation = 0;
const message = text => { $("message").textContent = text; };
const clearFrame = () => { generation++; frame = undefined; $("frame").removeAttribute("src"); $("text").value = ""; };
const params = new URLSearchParams(location.search);
for (const key of ["job", "tab", "session"]) if (params.has(key)) $(key).value = params.get(key);
async function request(endpoint, body) {
  const response = await fetch("/owner/browser/" + endpoint, { method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json", ...(csrf ? { "X-Reach-Owner-CSRF": csrf } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) {
    if (response.status === 401) { csrf = ""; $("login").hidden = false; $("target").hidden = true; $("viewer").hidden = true; }
    throw new Error(response.status === 401 ? "Owner session expired. Sign in again; the task stays held." : "The request was not confirmed. Check status and refresh the view. Do not resend an input automatically.");
  }
  return response.json();
}
async function run(operation) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("button").forEach(button => { if (!["stop", "logout"].includes(button.id)) button.disabled = true; });
  try { await operation(); } catch (error) { clearFrame(); message(error.message); }
  finally { busy = false; document.querySelectorAll("button").forEach(button => { button.disabled = false; }); }
}
async function refresh() {
  if (document.visibilityState !== "visible") return clearFrame();
  const current = ++generation;
  const result = await request("frame");
  if (current !== generation || document.visibilityState !== "visible") return;
  frame = result;
  $("frame").src = "data:image/png;base64," + result.data;
}
async function check() {
  const state = await request("state");
  takeoverId = state.id;
  $("recover").hidden = state.state !== "blocked";
  $("reattach").hidden = state.state !== "owner_control";
  if (state.state !== "owner_control") { clearFrame(); $("viewer").hidden = true; }
  message("Task state: " + state.state + (state.jobId ? "\nTask: " + state.jobId : ""));
}
$("login-form").addEventListener("submit", event => {
  event.preventDefault();
  void run(async () => {
    const key = $("key").value; $("key").value = "";
    const result = await request("session", { key }); csrf = result.csrf;
    $("login").hidden = true; $("target").hidden = false; $("logout").hidden = false;
    await check();
  });
});
$("begin").onclick = () => void run(async () => {
  const current = generation;
  const result = await request("begin", { jobId: $("job").value.trim(), tabId: $("tab").value.trim(), session: $("session").value });
  if (current !== generation || document.visibilityState !== "visible") return;
  takeoverId = result.id; $("site").textContent = "Approved site: " + result.origin;
  $("viewer").hidden = false; message("You have control for up to 5 minutes. Sign in, then return control."); await refresh();
});
async function input(action) {
  if (!frame || document.visibilityState !== "visible") throw new Error("Refresh the view before input.");
  const current = generation;
  const frameId = frame.frameId; frame = undefined;
  await request("input", { frameId, ...action });
  if (current !== generation || document.visibilityState !== "visible") return;
  await refresh();
}
$("frame").onclick = event => {
  if (!frame) return;
  const rect = $("frame").getBoundingClientRect(), x = (event.clientX - rect.left) * frame.width / rect.width, y = (event.clientY - rect.top) * frame.height / rect.height;
  void run(() => input({ action: "click", x, y }));
};
$("send").onclick = () => { const text = $("text").value; $("text").value = ""; void run(() => input({ action: "text", text })); };
document.querySelectorAll("[data-key]").forEach(button => { button.onclick = () => void run(() => input({ action: "key", key: button.dataset.key })); });
document.querySelectorAll("[data-scroll]").forEach(button => { button.onclick = () => void run(() => input({ action: "scroll", deltaY: Number(button.dataset.scroll) })); });
$("refresh").onclick = () => void run(refresh);
$("check").onclick = () => void run(check);
$("finish").onclick = () => void run(async () => { clearFrame(); const result = await request("finish", {}); $("viewer").hidden = true; message("Account verified. Return to chat and continue task " + result.jobId + ". No task action was replayed."); });
$("stop").onclick = () => {
  clearFrame(); $("viewer").hidden = true;
  void request("revoke", {}).then(check).catch(() => message("View cleared. Stop was not confirmed; the task stays held until verified. Check status before continuing."));
};
$("recover").onclick = () => void run(async () => { clearFrame(); await request("reconcile", { id: takeoverId }); await check(); });
$("reattach").onclick = () => void run(async () => { const current = generation; const state = await request("reattach", { id: takeoverId }); if (current !== generation || document.visibilityState !== "visible") return; $("site").textContent = "Approved site: " + state.origin; $("viewer").hidden = false; await refresh(); message("Reconnected to the same task. The original time limit is unchanged."); });
$("logout").onclick = () => {
  clearFrame(); $("viewer").hidden = true;
  void request("logout", {}).then(() => { csrf = ""; $("target").hidden = true; $("logout").hidden = true; $("login").hidden = false; message("Disconnected. Any unfinished private task remains held."); })
    .catch(() => message("View cleared. Disconnect was not confirmed; no input will be replayed."));
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState !== "visible") clearFrame(); });
window.addEventListener("pagehide", clearFrame);
