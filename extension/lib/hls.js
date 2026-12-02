// -----
// Minimal HLS (m3u8) parsing: master playlist -> variants; media playlist -> segments.
// Handles #EXT-X-MAP (fMP4 segments), #EXT-X-KEY METHOD=AES-128, #EXT-X-DISCONTINUITY.
// URLs are resolved against the playlist URL. Nothing here logs or stores anything.
// -----
function attrs(line) {
  const out = {};
  for (const m of line.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g)) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return out;
}

export function isMasterPlaylist(text) {
  return /#EXT-X-STREAM-INF/.test(text);
}

/** master playlist -> { variants: [{bandwidth, resolution, codecs, url}], audio: [{groupId, name, url, default}] } */
export function parseMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants = [], audio = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("#EXT-X-STREAM-INF:")) {
      const a = attrs(l.slice("#EXT-X-STREAM-INF:".length));
      const uri = lines[++i];
      if (!uri || uri.startsWith("#")) continue;
      variants.push({
        bandwidth: Number(a.BANDWIDTH || a["AVERAGE-BANDWIDTH"] || 0),
        resolution: a.RESOLUTION || null,
        codecs: a.CODECS || null,
        audioGroup: a.AUDIO || null,
        url: new URL(uri, baseUrl).href,
      });
    } else if (l.startsWith("#EXT-X-MEDIA:")) {
      const a = attrs(l.slice("#EXT-X-MEDIA:".length));
      if (a.TYPE === "AUDIO" && a.URI) audio.push({ groupId: a["GROUP-ID"], name: a.NAME, default: a.DEFAULT === "YES", url: new URL(a.URI, baseUrl).href });
    }
  }
  variants.sort((x, y) => y.bandwidth - x.bandwidth);
  return { variants, audio };
}

/** media playlist -> { segments: [{url, duration, seq, discontinuity, key: {url, iv}|null}], map: url|null, totalDuration, endList } */
export function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const segments = [];
  let map = null, key = null, duration = 0, seq = 0, discontinuity = false, endList = false, total = 0;
  for (const l of lines) {
    if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = Number(l.split(":")[1]);
    else if (l.startsWith("#EXTINF:")) duration = parseFloat(l.slice(8));
    else if (l.startsWith("#EXT-X-MAP:")) map = new URL(attrs(l.slice(11)).URI, baseUrl).href;
    else if (l.startsWith("#EXT-X-DISCONTINUITY")) discontinuity = true;
    else if (l.startsWith("#EXT-X-ENDLIST")) endList = true;
    else if (l.startsWith("#EXT-X-KEY:")) {
      const a = attrs(l.slice(11));
      if (a.METHOD === "NONE") key = null;
      else if (a.METHOD === "AES-128") key = { url: new URL(a.URI, baseUrl).href, iv: a.IV ? hexToBytes(a.IV) : null };
      else throw new Error(`unsupported HLS encryption: ${a.METHOD}`);
    } else if (!l.startsWith("#")) {
      segments.push({ url: new URL(l, baseUrl).href, duration, seq, discontinuity, key: key ? { url: key.url, iv: key.iv || seqToIv(seq) } : null });
      total += duration;
      seq++;
      discontinuity = false;
    }
  }
  return { segments, map, totalDuration: total, endList };
}

function hexToBytes(hex) {
  hex = hex.replace(/^0x/i, "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
  return out;
}

function seqToIv(seq) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, seq >>> 0, false);
  return iv;
}

/** Split segments into groups of about `seconds` each (never splitting a segment). */
export function groupSegments(segments, seconds = 10) {
  const groups = [];
  let cur = [], acc = 0, start = 0;
  for (const s of segments) {
    cur.push(s);
    acc += s.duration;
    if (acc >= seconds) { groups.push({ segments: cur, start, duration: acc }); start += acc; cur = []; acc = 0; }
  }
  if (cur.length) groups.push({ segments: cur, start, duration: acc });
  return groups;
}
