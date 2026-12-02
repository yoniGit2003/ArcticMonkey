// node tests/js/payload_cli.js <arg>...
//   <identity>            -> "<fingerprint> <112 payload bits> <round-tripped fingerprint>"  or "ERROR <msg>"
//   fp:<int>              -> "<112 payload bits>"  (payload of a given fingerprint)
//   user:<userKey>|<email> -> resolveIdentity: "<username> <fingerprint> <bits>"  or "ERROR <msg>"
import { fingerprint, makePayload, readPayload } from "../../extension/lib/payload.js";
import { resolveIdentity } from "../../extension/lib/identity.js";

for (const arg of process.argv.slice(2)) {
  try {
    if (arg.startsWith("fp:")) {
      console.log(makePayload(Number(arg.slice(3))).join(""));
    } else if (arg.startsWith("user:")) {
      const [userKey, email] = arg.slice(5).split("|");
      const r = await resolveIdentity({ userKey: userKey || undefined, email: email || undefined });
      console.log(r.error ? `ERROR ${r.error}` : `${r.username} ${r.fingerprint} ${r.payload.join("")}`);
    } else {
      const fp = await fingerprint(arg);
      const bits = makePayload(fp);
      console.log(`${fp} ${bits.join("")} ${readPayload(bits).fingerprint}`);
    }
  } catch (e) {
    console.log(`ERROR ${e.message}`);
  }
}
