// -----
// Panopto-specific helpers shared by the service worker, the offscreen job and the popup.
// -----

/**
 * DeliveryInfo JSON -> [{label, url, kind, raw}] ; kind = podcast | camera | screen | other.
 * The podcast (Panopto's own composite of camera + screen with its picture-in-picture switching)
 * is first and the default. Raw streams get plain labels; every stream gets the same watermark.
 */
export function listStreams(info) {
  const d = info && info.Delivery;
  if (!d) throw new Error("Unexpected DeliveryInfo response (no Delivery). " + (info && info.ErrorMessage ? info.ErrorMessage : ""));
  const out = [];
  for (const p of d.PodcastStreams || []) if (p.StreamUrl) out.push({ label: "Full lecture (recommended)", url: p.StreamUrl, kind: "podcast" });
  let cameras = 0, screens = 0, extras = 0;
  for (const s of d.Streams || []) {
    const u = s.StreamUrl || s.StreamHttpUrl;
    if (!u) continue;
    const text = `${s.Tag || ""} ${s.Name || ""}`.toLowerCase();
    let kind, label;
    if (/object|screen|slides|presentation|desktop|capture/.test(text)) { kind = "screen"; label = ++screens === 1 ? "Computer screen only" : `Computer screen ${screens}`; }
    else if (/dv|camera|video|webcam/.test(text)) { kind = "camera"; label = ++cameras === 1 ? "Classroom camera only" : cameras === 2 ? "Second camera" : `Camera ${cameras}`; }
    else { kind = "other"; label = `Extra video ${++extras}`; }
    out.push({ label, url: u, kind, raw: `${s.Tag || ""} ${s.Name || ""}`.trim() });
  }
  if (!out.length) throw new Error("DeliveryInfo lists no streams for this lecture.");
  return out;
}

/** A safe file name (relative to the Downloads folder) from the lecture title. */
export function fileName(title) {
  const base = (title || "lecture").replace(/\s*[-|–]\s*Panopto.*$/i, "").replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 120);
  return (base || "lecture") + ".mp4";
}

/** Host + path only: never the query string (signed URLs, tokens). */
export function safeUrl(u) {
  try { const x = new URL(u); return x.host + x.pathname; } catch { return "(url)"; }
}

export const isHls = (url) => /\.m3u8(\?|$)/i.test(url);

/**
 * Make sure the extension may fetch from the stream's host. Panopto hosts and the known Panopto
 * CloudFront distribution are granted at install; any other *.cloudfront.net distribution is
 * requested for exactly that host (must be called from a user gesture). Returns an error string
 * or null.
 */
export async function ensureHostPermission(url) {
  const origin = new URL(url).origin + "/*";
  if (await chrome.permissions.contains({ origins: [origin] })) return null;
  if (!/^https:\/\/[a-z0-9-]+\.cloudfront\.net$/i.test(new URL(url).origin)) {
    return `The stream is served from ${new URL(url).host}, which this extension is not allowed to fetch from. Report this host so it can be added.`;
  }
  const granted = await chrome.permissions.request({ origins: [origin] });
  return granted ? null : `Permission to fetch from ${new URL(url).host} was declined.`;
}
