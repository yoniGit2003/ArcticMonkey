// -----
// Who is signed in -> what goes into the watermark.
//
//   username: Panopto.user.userKey ("unified\tsitseluk1" -> "tsitseluk1"), else the local part
//             of Panopto.user.email. Never the full name, never supportEmailAddress.
//   payload:  30-bit fingerprint of the username (payload.js).
//
// resolveIdentity never guesses: if nothing usable is present it returns { error } and the
// popup disables the download.
// -----
import { normalizeUsername, fingerprint, makePayload, PAYLOAD_BITS } from "./payload.js";

export { PAYLOAD_BITS };

/** @param user {{userKey?: string, email?: string}} from Panopto.user */
export async function resolveIdentity(user) {
  if (!user || typeof user !== "object") return { error: "Panopto.user not found on this page" };

  let username = null, source = null;
  const fromKey = typeof user.userKey === "string" ? normalizeUsername(user.userKey) : "";
  const fromMail = typeof user.email === "string" && user.email.includes("@") ? normalizeUsername(user.email) : "";
  if (fromKey) { username = fromKey; source = "Panopto.user.userKey"; }
  else if (fromMail) { username = fromMail; source = "Panopto.user.email"; }
  else return { error: "Panopto.user has neither userKey nor email" };

  const fp = await fingerprint(username);
  return {
    username, source, fingerprint: fp, payload: makePayload(fp),
    note: fromKey && fromMail && fromKey !== fromMail ? `userKey '${fromKey}' differs from e-mail local part '${fromMail}'; using userKey` : null,
  };
}
