/**
 * Record ids. Forward has no server to hand out ids, so whoever creates a
 * record mints its id locally — on a laptop, in CI, in an agent — and two
 * people on different branches must never pick the same one (the id is the
 * record's filename under `.forward/`, so a clash is a merge conflict).
 *
 * Shape: `<prefix>_<time><random>`, e.g. `el_my2hssoh3k9q0v7tbe`.
 * - `prefix` names the record type, so an id reads well in a warning or a diff.
 * - `time` is `Date.now()` in base 36 (8 chars until the year 2059), so ids
 *   sort roughly by creation time.
 * - `random` is {@link ID_RANDOM_CHARS} chars of 5 bits each from the platform
 *   CSPRNG (50 bits): a clash needs the same millisecond *and* a 1-in-10^15 draw.
 *
 * Every character is `[0-9a-z_]`, so ids pass `SAFE_ID` in `repo/layout.ts`
 * and stay readable filenames. Existing ids of any other shape remain valid:
 * ids are opaque strings, never parsed.
 *
 * Browser-safe: uses `globalThis.crypto` (browsers, Node >= 20, VS Code).
 */

/** Number of random characters in an id. */
export const ID_RANDOM_CHARS = 10;

/** 32 symbols, so each random byte maps to one char with no modulo bias. */
const ALPHABET = "0123456789abcdefghijklmnopqrstuv";

/** A new, collision-resistant id for a record of the given type, e.g. `newId("el")`. */
export function newId(prefix: string): string {
  const bytes = new Uint8Array(ID_RANDOM_CHARS);
  globalThis.crypto.getRandomValues(bytes);
  let rand = "";
  for (const b of bytes) rand += ALPHABET[b & 31];
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}
