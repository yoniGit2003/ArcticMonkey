// node tests/js/selftest_cli.js  -> runs lib/ffmpeg_runner.js selfTest() against the vendored core in Node.
// The same function runs inside Chrome's offscreen document from the popup's Debug panel.
import { loadCore } from "./wasm_core.js";
import { selfTest, Runner } from "../../extension/lib/ffmpeg_runner.js";

const { ff, version } = await loadCore();
console.log(version.split(" Copyright")[0]);

// The extension's Runner and the Node adapter must expose the same methods the pipeline calls.
const NEEDED = ["writeFile", "readFile", "deleteFile", "exec"];
const missingRunner = NEEDED.filter((m) => typeof Runner.prototype[m] !== "function");
const missingNode = NEEDED.filter((m) => typeof ff[m] !== "function");
if (missingRunner.length || missingNode.length) {
  console.error(`API mismatch: Runner lacks [${missingRunner}], Node adapter lacks [${missingNode}]`);
  process.exit(1);
}
console.log(`Runner and Node adapter both expose ${NEEDED.join("/")}`);
console.log(await selfTest(ff));
