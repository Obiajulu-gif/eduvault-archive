/**
 * Boundary input parsing (#1262). Untrusted request values are parsed into a
 * safe shape or rejected with a typed reason; the parser never throws, so
 * malformed input cannot turn into a 500.
 */
export const MAX_ID_LENGTH = 128;
export const MAX_PAGE_SIZE = 100;

export function parseId(value) {
  if (typeof value !== "string") return { ok: false, reason: "not_a_string" };
  if (value.length === 0 || value.length > MAX_ID_LENGTH) return { ok: false, reason: "bad_length" };
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return { ok: false, reason: "bad_characters" };
  return { ok: true, value };
}

export function parsePageSize(value, fallback = 20) {
  if (value === undefined || value === null || value === "") return { ok: true, value: fallback };
  let n;
  try {
    n = typeof value === "number" ? value : Number(String(value).trim());
  } catch {
    // Hostile objects can throw from toString(); treat them as bad input.
    return { ok: false, reason: "not_a_positive_integer" };
  }
  if (!Number.isInteger(n) || n < 1) return { ok: false, reason: "not_a_positive_integer" };
  return { ok: true, value: Math.min(n, MAX_PAGE_SIZE) };
}
