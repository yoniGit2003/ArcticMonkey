// -----
// The download jobs, in the offscreen document (survives the popup closing and service-worker
// restarts; one job at a time, the rest wait in a queue that lives here).
//
//   HLS/TS:   fetch segments -> ~10 s groups -> ffmpeg remux (copy) -> fragmented MP4 pieces
//             appended to an OPFS file (init from the first group only)
//   HLS/fMP4: init + segments appended as they are
//   direct:   streamed byte copy
//   then:     lib/pipeline.js writes the watermarked copy into a second OPFS file (audio track
//             re-encoded with the audio mark in 95 s pieces, video copied; see lib/config.js)
//
// Nothing is held in memory beyond one group (~10 s). When done, the OPFS file is handed to the
// service worker as a blob: URL (disk-backed File) for chrome.downloads, then deleted on
// am:cleanup. Stream URLs stay in this document's memory only (never in storage); a job that
// waited in the queue asks the service worker for a fresh URL from the lecture tab first.
// Never stores, logs or displays cookies, tokens or signed URLs: logs carry hosts and paths only.
// -----
import { isMasterPlaylist, parseMaster, parseMedia, groupSegments } from "../lib/hls.js";
import { initSegment, fragments, concat } from "../lib/mp4.js";
import { Runner, selfTest } from "../lib/ffmpeg_runner.js";
import { isHls, safeUrl } from "../lib/panopto.js";
import { watermarkSource } from "../lib/pipeline.js";
import { WATERMARK } from "../lib/config.js";

const GROUP_SECONDS = 10;
const PARALLEL_FETCHES = 4;
const REFRESH_AFTER_MS = 30000;   // a job that waited longer than this gets its stream URL refreshed

const queue = [];                 // waiting jobs: { id, url, filename, title, user, fp, tabId, deliveryId, kind, raw, queuedAt }
const jobs = new Map();           // id -> finished-but-not-cleaned jobs (blob URL + OPFS files) and the running one
let current = null;               // the running job: { id, aborted, done, blobUrl, opfsName, srcName, log }
let logLines = [];                // the running job's log

// ---------- messaging ----------
const send = (msg) => chrome.runtime.sendMessage({ target: "background", ...msg }).catch(() => {});
const ask = (msg) => chrome.runtime.sendMessage({ target: "background", ...msg }).catch(() => null);
// One bar for the whole job: each stage reports 0..1 of itself and is mapped into its share of the
// total. With the video mark on, the download is ~5 % of the time; with the audio mark alone the
// processing takes about as long as the download.
const SPLIT = WATERMARK.video ? 0.05 : 0.5;
const STAGES = { download: [0, SPLIT], watermark: [SPLIT, 1 - SPLIT], done: [0, 1] };
let stageBase = 0, stageSpan = 1;
function setStage(name) { [stageBase, stageSpan] = STAGES[name]; }
let lastProgressAt = 0;
function progress(frac, stage, force = false) {
  const now = Date.now();
  if (!force && now - lastProgressAt < 400) return;
  lastProgressAt = now;
  const total = stageBase + stageSpan * Math.max(0, Math.min(1, frac));
  send({ type: "am:progress", id: current && current.id, progress: Math.min(1, total), stage, log: logLines.slice(-12) });
}
function log(line) { logLines.push(line); if (logLines.length > 400) logLines.shift(); }
const queueMeta = () => queue.map((j) => ({ id: j.id, title: j.title, filename: j.filename, user: j.user, deliveryId: j.deliveryId, kind: j.kind }));
const sendQueue = () => send({ type: "am:queue", queue: queueMeta() });

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return false;
  switch (msg.type) {
    case "am:job": {
      const { type, target, ...job } = msg;
      queue.push({ ...job, queuedAt: Date.now() });
      const startsNow = !current;
      if (!startsNow) sendQueue();
      pump();
      sendResponse({ ok: true, started: startsNow, position: startsNow ? 0 : queue.length });
      return false;
    }
    case "am:dequeue": {
      const i = queue.findIndex((j) => j.id === msg.id);
      if (i >= 0) queue.splice(i, 1);
      sendQueue();
      sendResponse({ ok: true, removed: i >= 0 });
      return false;
    }
    case "am:cancel":
      if (current && (!msg.id || msg.id === current.id)) current.aborted = true;
      sendResponse({ ok: true });
      return false;
    case "am:cleanup":
      cleanup(msg.id).then(() => sendResponse({ ok: true }));
      return true;
    case "am:queueState":
      sendResponse({ ok: true, queue: queueMeta(), running: current ? current.id : null });
      return false;
    case "am:selftest":
      runSelfTest().then((report) => sendResponse({ ok: true, report }), (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
      return true;
  }
  return false;
});

// Start the next queued job if nothing runs; called after every enqueue and every job end.
async function pump() {
  if (current || !queue.length) return;
  const job = queue.shift();
  sendQueue();
  current = { id: job.id, aborted: false, done: false, blobUrl: null, opfsName: null, srcName: null, log: [] };
  jobs.set(job.id, current);
  logLines = current.log;
  await send({ type: "am:started", id: job.id, title: job.title, filename: job.filename, user: job.user, fp: job.fp, deliveryId: job.deliveryId, kind: job.kind });
  try {
    await runJob(job);
  } finally {
    current = null;
    pump();
  }
}

// The same load + writeFile + exec + readFile the pipeline relies on, in THIS context.
async function runSelfTest() {
  const runner = new Runner();
  const t0 = Date.now();
  await runner.load();
  try {
    const report = await selfTest(runner);
    return `${report} (core loaded in ${Date.now() - t0} ms, ${chrome.runtime.getURL("vendor/ffmpeg/")})`;
  } finally {
    runner.terminate();
  }
}

// ---------- OPFS ----------
async function jobsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("jobs", { create: true });
}

async function opfsCreate(name) {
  const handle = await (await jobsDir()).getFileHandle(name, { create: true });
  return { handle, writable: await handle.createWritable() };
}

async function opfsRemove(name) {
  try { await (await jobsDir()).removeEntry(name); } catch {}
}

// Leftovers from an earlier document instance (extension reload mid-job) are never needed again.
async function opfsSweep() {
  try {
    const dir = await jobsDir();
    const names = [];
    for await (const name of dir.keys()) names.push(name);
    for (const n of names) await opfsRemove(n);
  } catch {}
}
opfsSweep();

/** Release a finished job's files once chrome.downloads has saved (or given up on) it. */
async function cleanup(id) {
  const job = jobs.get(id);
  if (!job) return;
  if (job.blobUrl) URL.revokeObjectURL(job.blobUrl);
  if (job.opfsName) await opfsRemove(job.opfsName);
  if (job.srcName) await opfsRemove(job.srcName);
  jobs.delete(id);
}

// ---------- fetching ----------
function checkAbort() { if (current && current.aborted) throw new Error("cancelled"); }

async function fetchBytes(url, { retries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      checkAbort();
      const r = await fetch(url, { credentials: "include" });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${safeUrl(url)}`);
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      if (attempt >= retries || (current && current.aborted)) throw e;
      await new Promise((res) => setTimeout(res, 500 * attempt));
    }
  }
}

async function fetchText(url) {
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${safeUrl(url)}`);
  return r.text();
}

const keyCache = new Map();
async function decryptIfNeeded(seg, bytes) {
  if (!seg.key) return bytes;
  if (!keyCache.has(seg.key.url)) {
    const raw = await fetchBytes(seg.key.url);
    keyCache.set(seg.key.url, await crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["decrypt"]));
  }
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: seg.key.iv }, keyCache.get(seg.key.url), bytes));
}

async function fetchSegments(segments, onOne) {
  const out = new Array(segments.length);
  let next = 0;
  async function worker() {
    while (next < segments.length) {
      checkAbort();
      const i = next++;
      out[i] = await decryptIfNeeded(segments[i], await fetchBytes(segments[i].url));
      onOne && onOne(i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_FETCHES, segments.length) }, worker));
  return out;
}

// ---------- download paths ----------
async function resolveMediaPlaylist(url) {
  let text = await fetchText(url);
  let playlistUrl = url;
  if (isMasterPlaylist(text)) {
    const { variants, audio } = parseMaster(text, url);
    if (!variants.length) throw new Error("master playlist has no variants");
    const v = variants[0];
    log(`variant: ${v.resolution || "?"} @ ${(v.bandwidth / 1000) | 0} kbit/s`);
    if (audio.length && v.audioGroup) log("NOTE: separate audio playlist present; only muxed audio is handled so far - report if the file is silent.");
    playlistUrl = v.url;
    text = await fetchText(playlistUrl);
  }
  return parseMedia(text, playlistUrl);
}

async function downloadHls(url, writable) {
  const media = await resolveMediaPlaylist(url);
  const segs = media.segments;
  if (!segs.length) throw new Error("media playlist has no segments");
  log(`${segs.length} segments, ${media.totalDuration.toFixed(0)} s${media.map ? ", fMP4" : ", MPEG-TS"}${segs.some((s) => s.key) ? ", AES-128" : ""}`);
  if (segs.some((s) => s.discontinuity)) log("NOTE: playlist has discontinuities; timestamps may jump there.");

  let done = 0;
  const tick = () => { done++; progress(done / segs.length, `downloading… ${done}/${segs.length} segments`); };
  const groups = groupSegments(segs, GROUP_SECONDS);

  if (media.map) {
    await writable.write(await fetchBytes(media.map));
    for (const group of groups) {
      checkAbort();
      await writable.write(concat(await fetchSegments(group.segments, tick)));
    }
    return;
  }

  progress(0, "downloading… loading the remuxer", true);
  const runner = new Runner((m) => { if (/error|invalid|fail/i.test(m)) log("ffmpeg: " + m); });
  await runner.load();
  log("ffmpeg.wasm loaded");
  try {
    let seq = 1, offset = 0;
    for (let g = 0; g < groups.length; g++) {
      checkAbort();
      const ts = concat(await fetchSegments(groups[g].segments, tick));
      if (g === 0) {
        const info = await runner.probe(ts);
        offset = info.start;
        log(`video ${info.width}x${info.height} @ ${info.fps} fps, audio: ${info.hasAudio ? "yes" : "no"}, stream starts at ${offset.toFixed(3)} s`);
      }
      const mp4 = await runner.remuxCopy(ts, offset);
      if (g === 0) await writable.write(initSegment(mp4));
      const fr = fragments(mp4, seq);
      seq = fr.nextSeq;
      await writable.write(fr.bytes);
      progress(done / segs.length, `downloading… group ${g + 1}/${groups.length}`);
    }
  } finally {
    runner.terminate();
  }
}

async function downloadDirect(url, writable) {
  let r;
  try {
    r = await fetch(url, { credentials: "include" });
  } catch (e) {
    throw new Error(`${e.message} (${safeUrl(url).split("/")[0]}): the host is probably not in the extension's host permissions`);
  }
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status} for ${safeUrl(url)}`);
  const total = Number(r.headers.get("content-length")) || 0;
  const reader = r.body.getReader();
  let got = 0;
  for (;;) {
    if (current.aborted) { await reader.cancel(); throw new Error("cancelled"); }
    const { value, done } = await reader.read();
    if (done) break;
    await writable.write(value);
    got += value.length;
    progress(total ? got / total : 0, `downloading… ${(got / 1048576).toFixed(0)} MB${total ? ` of ${(total / 1048576).toFixed(0)} MB` : ""}`);
  }
}

// ---------- stage 2: the watermark ----------
// Stage 1 (download) wrote the source MP4 to OPFS; this reads it by byte ranges, marks the audio
// (and, if switched on, every Nth ~10 s video piece) and writes the result to a second OPFS file.
async function watermarkStage(srcFile, fp, writable) {
  const cores = navigator.hardwareConcurrency || 2;
  const k = Math.max(1, Math.min(WATERMARK.maxWorkers, WATERMARK.workers || cores));
  progress(0, `processing… loading the encoder (${k} workers)`, true);
  const runners = Array.from({ length: k }, () => new Runner((m) => { if (/error|invalid|fail/i.test(m)) log("ffmpeg: " + m); }));
  await Promise.all(runners.map((r) => r.load()));
  log(`ffmpeg.wasm loaded in ${k} worker(s) (${cores} CPU cores)`);
  try {
    const source = { size: srcFile.size, slice: async (a, b) => new Uint8Array(await srcFile.slice(a, b).arrayBuffer()) };
    return await watermarkSource({
      source, ffs: runners, fp, ...WATERMARK,
      write: async (bytes) => { checkAbort(); await writable.write(bytes); },
      log,
      onProgress: (frac, stage) => progress(frac, "processing… " + stage),
    });
  } finally {
    runners.forEach((r) => r.terminate());
  }
}

// ---------- the job ----------
async function runJob(job) {
  const { id, filename, fp } = job;
  let { url } = job;
  const srcName = `src-${id}.mp4`, outName = `job-${id}.mp4`;
  current.opfsName = outName;
  current.srcName = srcName;
  const t0 = performance.now();
  let writable = null;
  try {
    if (Date.now() - job.queuedAt > REFRESH_AFTER_MS) {
      // the signed URL may have aged in the queue; the lecture tab (if still open) gives a fresh one
      const r = await ask({ type: "am:refresh", tabId: job.tabId, deliveryId: job.deliveryId, kind: job.kind, raw: job.raw });
      if (r && r.ok && r.url) { url = r.url; log("stream URL refreshed from the lecture tab"); }
      else log("lecture tab not reachable; using the URL from when the job was queued");
    }
    log(`stream: ${safeUrl(url)}`);
    setStage("download");
    progress(0, "downloading…", true);
    // stage 1: fetch the stream into an OPFS MP4 (byte copy, or HLS remux)
    const src = await opfsCreate(srcName);
    writable = src.writable;
    if (isHls(url)) await downloadHls(url, writable);
    else await downloadDirect(url, writable);
    await writable.close();
    writable = null;
    const srcFile = await src.handle.getFile();
    log(`downloaded: ${(srcFile.size / 1048576).toFixed(0)} MB in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
    // stage 2: watermark into the output file
    setStage("watermark");
    const out = await opfsCreate(outName);
    writable = out.writable;
    const stats = await watermarkStage(srcFile, fp, writable);
    await writable.close();
    writable = null;
    await opfsRemove(srcName);
    current.srcName = null;
    const file = await out.handle.getFile();
    current.blobUrl = URL.createObjectURL(file);
    current.done = true;
    const seconds = (performance.now() - t0) / 1000;
    log(`finished: ${(file.size / 1048576).toFixed(0)} MB in ${seconds.toFixed(0)} s; ${stats.summary}`);
    setStage("done");
    progress(1, "finished", true);
    await send({ type: "am:finished", id, blobUrl: current.blobUrl, filename, bytes: file.size, seconds, summary: stats.summary, log: logLines.slice() });
  } catch (e) {
    const cancelled = !!(current && current.aborted);
    if (writable) { try { await writable.abort(); } catch {} }
    await opfsRemove(srcName);
    await opfsRemove(outName);
    jobs.delete(id);
    log((cancelled ? "cancelled" : "ERROR ") + (e && e.message || e));
    await send({ type: "am:failed", id, cancelled, error: String(e && e.message || e), log: logLines.slice(-20) });
  }
}
