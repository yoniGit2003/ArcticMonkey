// -----
// Popup: lecture name, stream list, Download button, the watermark notice and the job list
// (finished + running + waiting jobs, one at a time). The jobs run in the offscreen document via
// the service worker, so this popup can be closed and reopened; it shows whatever the service
// worker reports. Identity is still resolved here (it is needed for the watermark) but is only
// shown in the dev-only Debug panel.
// -----
import { resolveIdentity, PAYLOAD_BITS } from "../lib/identity.js";
import { formatFingerprint } from "../lib/payload.js";
import { fileName, isHls, safeUrl, ensureHostPermission } from "../lib/panopto.js";
import { DEV } from "../lib/config.js";

const $ = (id) => document.getElementById(id);
const bg = (msg) => chrome.runtime.sendMessage({ target: "background", ...msg }).then((r) => {
  if (!r) throw new Error("no response from the service worker");
  if (!r.ok) throw new Error(r.error);
  return r;
});

// Runs INSIDE the Panopto page (MAIN world). Reads only Panopto.user.userKey / .email.
function probePanoptoUser() {
  try {
    const u = window.Panopto && window.Panopto.user;
    if (!u || typeof u !== "object") return { present: false };
    return { present: true, userKey: typeof u.userKey === "string" ? u.userKey : null, email: typeof u.email === "string" ? u.email : null };
  } catch (e) {
    return { present: false, error: String(e) };
  }
}

// Only problems and "nothing to do here" messages are shown; success is visible in the UI itself.
function setStatus(text, isError = false) {
  const el = $("status");
  el.textContent = text || "";
  el.classList.toggle("error", isError);
  el.classList.toggle("hidden", !text);
}

// ---------- monkey: click to breathe (a fast re-click restarts the animation) ----------
{
  const monkey = $("monkey");
  let endT;
  monkey.addEventListener("click", () => {
    clearTimeout(endT);
    monkey.classList.remove("breathe");
    void monkey.offsetWidth;                       // restart the CSS animations
    monkey.classList.add("breathe");
    endT = setTimeout(() => monkey.classList.remove("breathe"), 2000);
  });
}

// ---------- random icicles under a progress bar (stable per job id) ----------
function seeded(id) {
  let h = 2166136261;
  for (const c of String(id)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0) / 4294967296;
}
function icicleSVG(id) {
  const rnd = seeded(id);
  const px = (x, y, w, h, c) => `<rect x='${x}' y='${y}' width='${w}' height='${h}' fill='${c}'/>`;
  let r = "", x = 1 + Math.floor(rnd() * 4);
  while (x < 150) {
    const L = 1 + Math.floor(rnd() * (rnd() < 0.35 ? 5 : 3));
    if (L >= 3) r += px(x, 0, 2, 1, "#7cc4ee");
    r += px(x, 0, 1, L - 1, "#7cc4ee") + px(x, L - 1, 1, 1, "#3a8fd0");
    if (L >= 4 && rnd() < 0.5) r += px(x, L + 1, 1, 1, "#7cc4ee");
    x += 4 + Math.floor(rnd() * 11);
  }
  return "data:image/svg+xml," + encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='300' height='14' viewBox='0 0 150 7' shape-rendering='crispEdges'>${r}</svg>`);
}

// ---------- job list ----------
// state = { job, queue: [{id, title, filename}], history: [{id, status, filename, title, error}] }
let lastState = { job: { status: "idle" }, queue: [], history: [] };
const cards = new Map();   // job id -> card element (kept between renders so scroll position and icicles stay)

function jobItems(state) {
  const items = [];
  for (const h of [...(state.history || [])].reverse()) items.push({ id: h.id, name: h.title || h.filename, state: h.status, progress: 1, error: h.error });
  const j = state.job || { status: "idle" };
  if (j.status !== "idle") items.push({ id: j.id, name: j.title || j.filename, state: j.status, progress: j.status === "running" ? j.progress || 0 : 1, error: j.error, stage: j.stage });
  for (const q of state.queue || []) items.push({ id: q.id, name: q.title || q.filename, state: "waiting", progress: 0 });
  return items;
}

function makeCard(it) {
  const el = document.createElement("div");
  el.className = "card";
  el.innerHTML = `<div class="lecture"></div><div class="msg hidden"></div><button class="x hidden" title="">×</button>
    <div class="bar"><div class="fill"><div class="icicles"><img alt=""></div></div></div>`;
  el.querySelector(".icicles img").src = icicleSVG(it.id);
  el.querySelector(".x").addEventListener("click", () => {
    const st = el.dataset.state;
    const p = st === "waiting" ? bg({ type: "am:dequeue", id: el.dataset.id }) : bg({ type: "am:cancel", id: el.dataset.id });
    p.catch((e) => setStatus("Could not " + (st === "waiting" ? "remove" : "cancel") + ": " + e.message, true));
  });
  return el;
}

function renderJob(state) {
  lastState = state;
  const items = jobItems(state);
  const list = $("jobs");

  for (const [id, el] of cards) if (!items.some((it) => it.id === id)) { el.remove(); cards.delete(id); }
  for (const it of items) {
    let el = cards.get(it.id);
    if (!el) { el = makeCard(it); cards.set(it.id, el); }
    el.dataset.id = it.id;
    el.dataset.state = it.state;
    el.className = "card " + it.state;
    el.querySelector(".lecture").textContent = it.name || "—";
    el.querySelector(".lecture").title = it.name || "";
    el.querySelector(".fill").style.width = `${Math.round(it.progress * 100)}%`;
    // one line under the bar: what the job is doing (one bar covers download + watermarking)
    const msg = el.querySelector(".msg");
    // (release build: the service worker only passes a neutral stage text, never the watermark detail)
    msg.textContent = it.state === "error" ? "Failed: " + (it.error || "unknown error")
      : it.state === "running" ? `${Math.round(it.progress * 100)}% · ${it.stage || "Preparing your download…"}`
      : it.state === "saving" ? "Saving…"
      : it.state === "done" ? "Saved" : "";
    msg.classList.toggle("hidden", !msg.textContent);
    const x = el.querySelector(".x");
    x.classList.toggle("hidden", !(it.state === "waiting" || it.state === "running"));
    x.title = it.state === "waiting" ? "Remove from the queue" : "Cancel this download";
    list.append(el);                                  // append keeps the order (moves existing nodes)
  }

  const n = items.length;
  $("job").classList.toggle("hidden", !n);
  $("job").className = `job${n ? "" : " hidden"} n${Math.min(Math.max(n, 1), 4)}`;
  $("jobs-label").textContent = n > 1 ? `Jobs (${n})` : "Job";

  const j = state.job || { status: "idle" };
  // the job log (per-piece modes, traceable stretches) is a dev-build view only
  $("job-log").textContent = DEV ? (j.log || []).join("\n") : "";
  $("log-box").classList.toggle("hidden", !DEV || !(j.log && j.log.length));

  $("download").disabled = $("download").dataset.ready !== "1";
  $("streams").disabled = !$("streams").options.length || $("streams").options[0].value === "";
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.target === "popup" && msg.type === "am:state") renderJob(msg.state);
});

$("dismiss").addEventListener("click", async () => {
  // removes every finished/failed job; the running job and the waiting ones stay
  try { await bg({ type: "am:reset" }); renderJob((await bg({ type: "am:status" })).state); }
  catch (e) { setStatus("Could not dismiss: " + e.message, true); }
});

// ---------- main ----------
async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const { state } = await bg({ type: "am:status" });

  if (!tab || !tab.url || !/^https:\/\/[^/]*panopto\.(com|eu)\/Panopto\/Pages\/(Viewer|Embed)\.aspx/i.test(tab.url)) {
    const busy = state.job.status !== "idle" || state.queue.length;
    setStatus(busy ? "Open a lecture page to queue another download." : "Open a Panopto lecture page, then click this button again.");
    renderJob(state);
    return;
  }

  let page = { deliveryId: null, title: "" };
  try { page = await chrome.tabs.sendMessage(tab.id, { type: "am:page" }); } catch { /* injected on demand by the service worker later */ }
  const deliveryId = page.deliveryId || new URL(tab.url).searchParams.get("id");
  const title = (page.title || tab.title || "").replace(/\s*[-|–]\s*Panopto.*$/i, "").trim();
  $("lecture").textContent = title || deliveryId || "—";
  $("actions").classList.remove("hidden");

  let user = { present: false };
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: probePanoptoUser });
    user = results?.[0]?.result || user;
  } catch (e) {
    user = { present: false, error: String(e) };
  }

  let res = await resolveIdentity(user.present ? user : null);
  const applyIdentity = (r) => {
    $("who-source").textContent = r.source || "—";
    $("who").textContent = r.error ? "not found" : r.username;
    $("fingerprint").textContent = r.error ? "—" : `${formatFingerprint(r.fingerprint)} · ${PAYLOAD_BITS} bits`;
    if (r.error) setStatus("Cannot personalize this download: " + r.error, true);
    else setStatus("");
    $("download").dataset.ready = r.error || !deliveryId ? "0" : "1";
  };
  applyIdentity(res);
  renderJob(state);

  // stream list, via the service worker (which injects the content script if needed).
  // "Full lecture" (Panopto's podcast composite) is first and the default; raw streams follow.
  let allStreams = [], streams = [];
  const sel = $("streams");
  try {
    ({ streams: allStreams } = await bg({ type: "am:streams", tabId: tab.id, deliveryId }));
    streams = allStreams;
    sel.innerHTML = "";
    streams.forEach((s, i) => sel.append(Object.assign(document.createElement("option"), { value: String(i), textContent: s.label })));
    sel.value = String(Math.max(0, streams.findIndex((s) => s.kind === "podcast")));
  } catch (e) {
    sel.innerHTML = `<option value="">no streams found</option>`;
    setStatus("Could not read the streams: " + e.message, true);
    $("download").dataset.ready = "0";
  }
  renderJob(await bg({ type: "am:status" }).then((r) => r.state));

  $("download").addEventListener("click", async () => {
    const s = streams[Number(sel.value)];
    if (!s || res.error) return;
    $("download").disabled = true;
    try {
      const denied = await ensureHostPermission(s.url);          // may prompt; must stay inside the click
      if (denied) throw new Error(denied);
      await bg({ type: "am:start", tabId: tab.id, deliveryId, url: s.url, kind: s.kind, raw: s.raw || "", title, filename: fileName(title), user: res.username, fp: res.fingerprint });
      if (!res.error) setStatus("");
    } catch (e) {
      setStatus("Could not start: " + e.message, true);
    } finally {
      $("download").disabled = $("download").dataset.ready !== "1";
    }
  });

  if (DEV) {
    $("debug").classList.remove("hidden");
    $("selftest").addEventListener("click", async () => {
      const el = $("selftest-result");
      el.textContent = "running in the offscreen document…";
      try { el.textContent = (await bg({ type: "am:selftest" })).report; }
      catch (e) { el.textContent = "FAILED: " + e.message; }
    });
    const dump = (r) => JSON.stringify({ url: tab.url, deliveryId, panoptoUser: user, resolved: { ...r, payload: r.payload ? r.payload.join("") : undefined }, streams: allStreams.map((s) => ({ kind: s.kind, label: s.label, raw: s.raw, hls: isHls(s.url), host: safeUrl(s.url).split("/")[0] })) }, null, 2);
    $("raw").textContent = dump(res);
    $("override").addEventListener("input", async (e) => {
      const v = e.target.value.trim();
      const r = v ? await resolveIdentity(v.includes("@") ? { email: v } : { userKey: v }) : await resolveIdentity(user.present ? user : null);
      if (v) r.source = "manual override (dev)";
      res = r;
      applyIdentity(r);
      renderJob(await bg({ type: "am:status" }).then((x) => x.state));
      $("raw").textContent = dump(r);
    });
  }
}

main().catch((e) => setStatus("Error: " + e.message, true));
