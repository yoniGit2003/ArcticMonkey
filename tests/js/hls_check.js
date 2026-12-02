// node tests/js/hls_check.js  -> exits 1 on any mismatch. Unit check of extension/lib/hls.js.
import { isMasterPlaylist, parseMaster, parseMedia, groupSegments } from "../../extension/lib/hls.js";
import assert from "node:assert/strict";

const master = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360", "low/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"', "high/index.m3u8",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/index.m3u8"', "",
].join("\n");
const m = parseMaster(master, "https://cdn.example/x/master.m3u8?sig=abc");
assert.equal(m.variants.length, 2);
assert.equal(m.variants[0].resolution, "1280x720");                       // sorted by bandwidth, highest first
assert.equal(m.variants[0].url, "https://cdn.example/x/high/index.m3u8");
assert.equal(m.variants[0].audioGroup, "aud");
assert.equal(m.audio[0].url, "https://cdn.example/x/audio/index.m3u8");
assert.ok(isMasterPlaylist(master));

const media = [
  "#EXTM3U", "#EXT-X-TARGETDURATION:4", "#EXT-X-MEDIA-SEQUENCE:7",
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000009',
  "#EXTINF:4.0,", "seg7.ts",
  "#EXTINF:4.0,", "seg8.ts",
  "#EXT-X-KEY:METHOD=AES-128,URI=\"key2.bin\"",                              // no IV -> sequence number
  "#EXT-X-DISCONTINUITY",
  "#EXTINF:3.5,", "seg9.ts",
  "#EXTINF:3.5,", "https://other.cdn/abs/seg10.ts",
  "#EXT-X-ENDLIST", "",
].join("\n");
const p = parseMedia(media, "https://cdn.example/x/high/index.m3u8");
assert.ok(!isMasterPlaylist(media));
assert.equal(p.segments.length, 4);
assert.deepEqual(p.segments.map((s) => s.seq), [7, 8, 9, 10]);
assert.equal(p.segments[0].url, "https://cdn.example/x/high/seg7.ts");
assert.equal(p.segments[3].url, "https://other.cdn/abs/seg10.ts");
assert.equal(p.segments[0].key.url, "https://cdn.example/x/high/key.bin");
assert.equal(p.segments[0].key.iv[15], 9);                                   // explicit IV
assert.equal(p.segments[2].key.url, "https://cdn.example/x/high/key2.bin");
assert.equal(p.segments[2].key.iv[15], 9);                                   // IV from sequence number 9
assert.equal(p.segments[3].key.iv[15], 10);
assert.deepEqual(p.segments.map((s) => s.discontinuity), [false, false, true, false]);
assert.equal(p.totalDuration, 15);
assert.ok(p.endList);
assert.equal(p.map, null);

const g = groupSegments(p.segments, 10);
assert.deepEqual(g.map((x) => [x.start, x.duration, x.segments.length]), [[0, 11.5, 3], [11.5, 3.5, 1]]);

const fmp4 = ["#EXTM3U", '#EXT-X-MAP:URI="init.mp4"', "#EXTINF:6,", "s1.m4s", "#EXTINF:6,", "s2.m4s", ""].join("\n");
assert.equal(parseMedia(fmp4, "https://h/p/x.m3u8").map, "https://h/p/init.mp4");

assert.throws(() => parseMedia('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXTINF:1,\na.ts\n', "https://h/x.m3u8"), /unsupported HLS encryption/);
console.log("hls.js: all checks passed");
