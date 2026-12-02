// -----
// Service worker: the coordinator.
//
//   popup  --am:streams-->  SW  --(content script)-->  Panopto page: DeliveryInfo
//   popup  --am:start---->  SW  --am:job-->  offscreen document (queue; ffmpeg.wasm, OPFS)
//   offscreen --am:started/am:queue/am:progress/am:finished/am:failed-->  SW  -> badge, storage, popup
//   SW --chrome.downloads.download(blob URL from OPFS file)--> Downloads folder
//
// The jobs and the queue live in the offscreen document so they survive the popup closing and
// this worker being suspended. What the popup shows (current job, queue, recent results) is
// mirrored in chrome.storage.session: never stream URLs, never cookies or tokens.
// -----
import { listStreams } from "./lib/panopto.js";
import { DEV } from "./lib/config.js";

// What the popup may see. A release build shows a neutral status only: the per-piece log, the
// finished summary and the stage detail say which stretches carry a mark, i.e. what is safe to
// leak. They exist only in the dev build (Debug panel).
function forPopup(patch) {
  if (DEV) return patch;
  const { log, summary, stage, ...rest } = patch;
  if (stage !== undefined) rest.stage = stage === "saving to Downloads" ? "Saving…" : stage === "finished" ? "Saving…" : stage === "failed" || stage === "cancelled" ? stage : "Preparing your download…";
  return rest;
}

const STATE_KEY = "state";
const IDLE_JOB = { status: "idle" };
const EMPTY = { job: IDLE_JOB, queue: [], history: [] };
const HISTORY_MAX = 5;

// ---------- state ----------
async function getState() {
  const r = await chrome.storage.session.get(STATE_KEY);
  return { ...EMPTY, ...(r[STATE_KEY] || {}) };
}

// Updates are serialized: messages from the offscreen document arrive back to back (the last
// progress report and "finished"), and a read-modify-write race would drop the newer one.
// patch: an object merged into the current job, or a function(state) -> state.
let chain = Promise.resolve();
function setState(patch) {
  const run = async () => {
    const prev = await getState();
    const next = typeof patch === "function" ? patch(prev) : { ...prev, job: { ...prev.job, ...patch, updated: Date.now() } };
    await chrome.storage.session.set({ [STATE_KEY]: next });
    await updateBadge(next);
    chrome.runtime.sendMessage({ target: "popup", type: "am:state", state: next }).catch(() => {});
    return next;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

async function updateBadge(st) {
  const s = st.job;
  let text = "", color = "#1f5fbf";
  if (s.status === "running") text = `${Math.round((s.progress || 0) * 100)}%`;
  else if (s.status === "saving") text = "…";
  else if (s.status === "done") { text = "✓"; color = "#1e8e3e"; }
  else if (s.status === "error") { text = "!"; color = "#c0392b"; }
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
}

// ---------- content script ----------
async function ensureContentScript(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "am:ping" }); return; } catch {}
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content/viewer.js"] });
  await chrome.tabs.sendMessage(tabId, { type: "am:ping" });        // throws if still unreachable
}

async function fetchStreams(tabId, deliveryId) {
  await ensureContentScript(tabId);
  const r = await chrome.tabs.sendMessage(tabId, { type: "am:deliveryInfo", deliveryId });
  if (!r || !r.ok) throw new Error("Panopto did not return stream information: " + (r && r.error || "no response"));
  return listStreams(r.info);
}

// ---------- offscreen document ----------
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: "offscreen/offscreen.html",
    reasons: ["WORKERS", "BLOBS"],
    justification: "Runs ffmpeg.wasm in a worker to assemble the personalized lecture download and hands the file to chrome.downloads",
  });
}

async function toOffscreen(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: "offscreen", ...msg });
}

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === "offscreen" || msg.target === "popup") return false;
  handle(msg, sender).then((r) => sendResponse({ ok: true, ...r }), (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;
});

// Patch a job wherever it is: the current one or already in the history list.
function patchJob(st, id, patch) {
  if (st.job.id === id) return { ...st, job: { ...st.job, ...patch, updated: Date.now() } };
  if (st.history.some((h) => h.id === id)) return { ...st, history: st.history.map((h) => (h.id === id ? { ...h, ...patch } : h)) };
  return st;
}

// A finished/failed job makes room for the next one: it moves to the history list.
function retire(st) {
  const j = st.job;
  if (j.status === "idle") return st;
  const entry = { id: j.id, status: j.status, filename: j.filename, title: j.title, user: j.user, bytes: j.bytes, seconds: j.seconds, error: j.error, downloadId: j.downloadId, summary: j.summary, updated: j.updated };
  return { ...st, job: IDLE_JOB, history: [entry, ...st.history.filter((h) => h.id !== j.id)].slice(0, HISTORY_MAX) };
}

async function handle(msg) {
  switch (msg.type) {
    case "am:status":
      return { state: await getState() };

    case "am:streams":
      return { streams: await fetchStreams(msg.tabId, msg.deliveryId) };

    case "am:start": {
      const st = await getState();
      const same = (x) => x && x.deliveryId === msg.deliveryId && x.kind === msg.kind;
      if ((st.job.status === "running" || st.job.status === "saving") && same(st.job)) throw new Error("This lecture and stream is already downloading.");
      if (st.queue.some(same)) throw new Error("This lecture and stream is already in the queue.");
      const id = crypto.randomUUID();
      const r = await toOffscreen({ type: "am:job", id, url: msg.url, fp: msg.fp, filename: msg.filename, title: msg.title, user: msg.user,
                                    tabId: msg.tabId, deliveryId: msg.deliveryId, kind: msg.kind, raw: msg.raw });
      if (!r || r.ok === false) throw new Error("Could not hand the job to the background runner: " + (r && r.error || "no answer"));
      return { queued: !r.started, position: r.position };
    }

    case "am:dequeue": {
      const r = await toOffscreen({ type: "am:dequeue", id: msg.id });
      return { removed: !!(r && r.removed) };
    }

    case "am:cancel":
      await toOffscreen({ type: "am:cancel", id: msg.id }).catch(() => {});
      return {};

    case "am:selftest": {
      const r = await toOffscreen({ type: "am:selftest" });
      if (!r || !r.ok) throw new Error(r && r.error || "no answer from the offscreen document");
      return { report: r.report };
    }

    case "am:reset":     // clears the finished/failed job and the history; a running job and the queue stay
      await setState((st) => ({ ...st, job: st.job.status === "running" || st.job.status === "saving" ? st.job : IDLE_JOB, history: [] }));
      return {};

    // ---- from the offscreen document ----
    case "am:started":
      await setState((st) => ({ ...retire(st), job: { id: msg.id, status: "running", progress: 0, stage: DEV ? "starting" : "Preparing your download…", title: msg.title, filename: msg.filename,
                                                     user: msg.user, fp: msg.fp, deliveryId: msg.deliveryId, kind: msg.kind, error: null, log: [], started: Date.now(), updated: Date.now() } }));
      return {};

    case "am:queue":
      await setState((st) => ({ ...st, queue: msg.queue }));
      return {};

    case "am:refresh": {  // a queued job is starting: a fresh stream URL from the lecture tab, if it is still open
      try {
        const streams = await fetchStreams(msg.tabId, msg.deliveryId);
        const s = streams.find((x) => x.kind === msg.kind && (x.raw || "") === (msg.raw || "")) || streams.find((x) => x.kind === msg.kind);
        return { url: s ? s.url : null };
      } catch {
        return { url: null };
      }
    }

    case "am:progress":
      await setState((st) => (st.job.id === msg.id ? patchJob(st, msg.id, forPopup({ status: "running", progress: msg.progress, stage: msg.stage, log: msg.log })) : st));
      return {};

    case "am:finished": {
      await setState((st) => patchJob(st, msg.id, forPopup({ status: "saving", progress: 1, stage: "saving to Downloads", log: msg.log, summary: msg.summary, bytes: msg.bytes, seconds: msg.seconds })));
      const downloadId = await chrome.downloads.download({ url: msg.blobUrl, filename: msg.filename, conflictAction: "uniquify", saveAs: false });
      await setState((st) => patchJob(st, msg.id, { downloadId }));
      return {};
    }

    case "am:failed":
      await setState((st) => patchJob(st, msg.id, forPopup({ status: msg.cancelled ? "idle" : "error", error: msg.cancelled ? null : msg.error, stage: msg.cancelled ? "cancelled" : "failed", log: msg.log })));
      return {};

    default:
      throw new Error("unknown message " + msg.type);
  }
}

// The save to the Downloads folder finished (or not): mark the job (current or already in the
// history) and let the offscreen document delete its files.
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  const st = await getState();
  const inJob = st.job.downloadId === delta.id ? st.job : null;
  const inHist = st.history.find((h) => h.downloadId === delta.id);
  const hit = inJob || inHist;
  if (!hit) return;
  const ok = delta.state.current === "complete";
  if (!ok && delta.state.current !== "interrupted") return;
  const patch = ok ? { status: "done", stage: "saved" } : { status: "error", stage: "failed", error: "Chrome interrupted the save to the Downloads folder." };
  await toOffscreen({ type: "am:cleanup", id: hit.id }).catch(() => {});
  await setState((s) => patchJob(s, hit.id, patch));
  if (ok && inJob) setTimeout(async () => { const s = await getState(); if (s.job.status === "done") updateBadge({ job: IDLE_JOB }); }, 15000);
});

chrome.runtime.onInstalled.addListener(() => updateBadge(EMPTY));
