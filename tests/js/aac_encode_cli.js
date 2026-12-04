// node tests/js/aac_encode_cli.js <in.s16le> <out.aac> <rate> <channels> <kbit>
// One uninterrupted AAC encode (ADTS) with the extension's ffmpeg.wasm core: the reference the
// pieced audio is compared with in tests/test_audio_pipeline.py.
import { readFileSync, writeFileSync } from "node:fs";
import { loadCore } from "./wasm_core.js";

const [inPath, outPath, rate, channels, kbit] = process.argv.slice(2);
const { ff } = await loadCore();
await ff.writeFile("a.pcm", new Uint8Array(readFileSync(inPath)));
await ff.exec(["-loglevel", "error", "-f", "s16le", "-ar", rate, "-ac", channels, "-i", "a.pcm", "-c:a", "aac", "-b:a", `${kbit}k`, "-f", "adts", "a.aac"]);
writeFileSync(outPath, await ff.readFile("a.aac"));
