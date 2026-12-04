// node tests/js/piece_probe.mjs <src.mp4> <pieceIndex>  — encode one piece like the pipeline does (no overlay) and
// compare the encoder's frame count / composition offsets with the source piece (debugging aid).
import { openSync, readSync, fstatSync } from "node:fs";
import { loadCore } from "./wasm_core.js";
import { parseMoov, buildInit, buildFragment, readMoof, listBoxes, concat } from "../../extension/lib/mp4.js";
import { readMoov, planPieces } from "../../extension/lib/pipeline.js";
const [srcPath, idxArg] = process.argv.slice(2);
const fd = openSync(srcPath, "r");
const source = { size: fstatSync(fd).size, slice: async (a, b) => { const buf = Buffer.alloc(b - a); readSync(fd, buf, 0, b - a, a); return new Uint8Array(buf); } };
const v = parseMoov(await readMoov(source)).tracks.find((t) => t.handler === "vide");
const piece = planPieces(v, 10)[Number(idxArg)];
const dur = v.dts[1] - v.dts[0];
let lo = Infinity, hi = 0;
for (let s = piece.from; s < piece.to; s++) { lo = Math.min(lo, v.offset[s]); hi = Math.max(hi, v.offset[s] + v.size[s]); }
const span = await source.slice(lo, hi);
const parts = [];
for (let s = piece.from; s < piece.to; s++) parts.push(span.subarray(v.offset[s] - lo, v.offset[s] - lo + v.size[s]));
const init = buildInit({ timescale: v.timescale, duration: 0, tracks: [{ ...v, sampleEntries: [v.sampleEntry], elst: null, duration: 0 }] });
const rebased = { ...v, dts: v.dts.map((d) => d - v.dts[piece.from]) };
const { ff } = await loadCore();
await ff.writeFile("piece.mp4", concat([init, buildFragment(1, rebased, piece.from, piece.to, concat(parts), 1)]));
const n = piece.to - piece.from;
console.log(`piece ${idxArg}: frames ${piece.from}-${piece.to} (${n}), source cts/frame: ${Array.from(v.cts.subarray(piece.from, piece.to)).map((c) => c / dur).join("")}`);
const logs = await ff.exec(["-i", "piece.mp4", "-vsync", "passthrough", "-f", "null", "-"]);
console.log("decode:", logs.filter((l) => /frame=|Past duration|non monotonic|reorder|dropping|dup/i.test(l)).slice(-4).join(" | "));
await ff.exec(["-loglevel", "info", "-i", "piece.mp4", "-an", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-profile:v", "main", "-bf", "2",
  "-x264-params", "b-pyramid=normal:rc-lookahead=0:sync-lookahead=0:scenecut=0", "-bsf:v", "dump_extra=freq=keyframe", "-video_track_timescale", String(v.timescale),
  "-movflags", "frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets", "-f", "mp4", "out.mp4"]).then((l) => console.log("encode:", l.filter((x) => /frame=|dup|drop|Past|non monotonic/i.test(x)).slice(-3).join(" | ")));
const out = await ff.readFile("out.mp4");
const cts = [];
for (const b of listBoxes(out).filter((b) => b.type === "moof")) for (const s of readMoof(out.subarray(b.start, b.end)).samples) cts.push(s.cts / dur);
console.log(`encoder: ${cts.length} frames, cts/frame: ${cts.map((c) => (c < 0 ? "m" + -c : c)).join("")}`);

// the pipeline's real command: overlay via blend (zero overlay here) — framesync may re-time frames
await ff.writeFile("wm.yuv", new Uint8Array(v.width * v.height * 3 / 2).fill(128).map((x, i) => (i < v.width * v.height ? 0 : 128)));
await ff.exec(["-loglevel", "info", "-i", "piece.mp4",
  "-stream_loop", "-1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${v.width}x${v.height}`, "-i", "wm.yuv",
  "-filter_complex", "[0:v]format=yuv420p[v];[v][1:v]blend=all_mode=grainmerge:shortest=1[out]", "-map", "[out]", "-an",
  "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-profile:v", "main", "-bf", "2",
  "-x264-params", "b-pyramid=normal:rc-lookahead=0:sync-lookahead=0:scenecut=0", "-bsf:v", "dump_extra=freq=keyframe", "-video_track_timescale", String(v.timescale),
  "-movflags", "frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets", "-f", "mp4", "out2.mp4"]).then((l) => console.log("blend encode:", l.filter((x) => /frame=.*Lsize|dup|drop|Past|non monotonic/i.test(x)).slice(-3).join(" | ")));
const out2 = await ff.readFile("out2.mp4");
const rows = [];
for (const b of listBoxes(out2).filter((b) => b.type === "moof")) for (const s of readMoof(out2.subarray(b.start, b.end)).samples) rows.push(s);
const durs = {}; rows.forEach((s, i) => { durs[s.dur] = (durs[s.dur] || 0) + 1; });
console.log(`blend encoder: ${rows.length} frames, durations: ${JSON.stringify(durs)}, first odd duration at frame ${rows.findIndex((s) => s.dur !== dur)}; cts/frame: ${rows.map((s) => (s.cts < 0 ? "m" + -s.cts / dur : s.cts / dur)).slice(0, 40).join("")}...`);
