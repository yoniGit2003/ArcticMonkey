// node tests/js/glue_cli.js <out.mp4> <group0.mp4> <group1.mp4> ...
// Glues fragmented-MP4 pieces the way download.js does: init from the first, fragments from all,
// moof sequence numbers renumbered. Used by tests/test_fmp4_glue.py with desktop ffmpeg output.
import { readFileSync, writeFileSync } from "node:fs";
import { initSegment, fragments, listBoxes } from "../../extension/lib/mp4.js";

const [out, ...groups] = process.argv.slice(2);
const parts = [];
let seq = 1;
groups.forEach((g, i) => {
  const u8 = new Uint8Array(readFileSync(g));
  const boxes = listBoxes(u8).map((b) => b.type);
  if (i === 0) parts.push(initSegment(u8));
  const fr = fragments(u8, seq);
  seq = fr.nextSeq;
  parts.push(fr.bytes);
  console.log(`${g}: boxes ${boxes.join(" ")}`);
});
const total = parts.reduce((n, p) => n + p.length, 0);
const all = new Uint8Array(total);
let pos = 0;
for (const p of parts) { all.set(p, pos); pos += p.length; }
writeFileSync(out, all);
console.log(`wrote ${out}: ${total} bytes, ${seq - 1} fragments`);
