import { describe, expect, it } from "vitest";
import { MAX_ID_LENGTH, MAX_PAGE_SIZE, parseId, parsePageSize } from "./boundaryInput.js";

// Deterministic PRNG (mulberry32) so a failing case is reproducible from the seed.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NASTY = ["", " ", "\0", "\n", "../etc/passwd", "'; DROP TABLE x;--", "<script>", "9".repeat(500), "ａｂｃ", "‮", "__proto__", "NaN", "Infinity", "-1", "1e9", "0x10"];

function randomValue(next) {
  const kinds = [
    () => NASTY[Math.floor(next() * NASTY.length)],
    () => String.fromCharCode(...Array.from({ length: Math.floor(next() * 200) }, () => Math.floor(next() * 65536))),
    () => next() * 1e12 - 5e11,
    () => ({ toString() { throw new Error("hostile"); } }),
    () => [next(), "x"],
    () => null,
    () => undefined,
    () => Symbol("s"),
    () => BigInt(Math.floor(next() * 1e6)),
  ];
  return kinds[Math.floor(next() * kinds.length)]();
}

describe("boundary input fuzzing (#1262)", () => {
  it("parseId never throws and only accepts safe ids", () => {
    const next = rng(1262);
    for (let i = 0; i < 2000; i += 1) {
      const res = parseId(randomValue(next));
      if (res.ok) {
        expect(res.value).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
        expect(res.value.length).toBeLessThanOrEqual(MAX_ID_LENGTH);
      }
    }
  });

  it("parsePageSize never throws and always stays within bounds", () => {
    const next = rng(2621);
    for (let i = 0; i < 2000; i += 1) {
      let res;
      try {
        res = parsePageSize(randomValue(next));
      } catch (err) {
        throw new Error(`parsePageSize threw on iteration ${i}: ${err.message}`);
      }
      if (res.ok) {
        expect(Number.isInteger(res.value)).toBe(true);
        expect(res.value).toBeGreaterThanOrEqual(1);
        expect(res.value).toBeLessThanOrEqual(MAX_PAGE_SIZE);
      }
    }
  });

  it("rejects the known-nasty fixed inputs", () => {
    for (const bad of ["", "../x", "a b", "\0", "x".repeat(MAX_ID_LENGTH + 1)]) {
      expect(parseId(bad).ok).toBe(false);
    }
    for (const bad of ["0", "-5", "1.5", "NaN", "abc"]) {
      expect(parsePageSize(bad).ok).toBe(false);
    }
  });
});
