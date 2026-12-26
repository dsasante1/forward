import { describe, expect, it } from "vitest";
import { ID_RANDOM_CHARS, newId } from "./ids.js";

// Mirrors SAFE_ID in repo/layout.ts: a new id must be usable as its own filename.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

describe("newId", () => {
  it("is <prefix>_<base36 time><random> and filename-safe", () => {
    const before = Date.now();
    const id = newId("el");
    const after = Date.now();
    const m = /^el_([0-9a-z]+)$/.exec(id);
    expect(m).not.toBeNull();
    const body = m![1]!;
    const time = parseInt(body.slice(0, body.length - ID_RANDOM_CHARS), 36);
    expect(time).toBeGreaterThanOrEqual(before);
    expect(time).toBeLessThanOrEqual(after);
    expect(body.slice(-ID_RANDOM_CHARS)).toMatch(/^[0-9a-v]+$/);
    expect(id).toMatch(SAFE_ID);
  });

  it("never repeats within the same millisecond", () => {
    // The old canvas ids were the timestamp alone, so a burst collided.
    const ids = Array.from({ length: 10_000 }, () => newId("el"));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
