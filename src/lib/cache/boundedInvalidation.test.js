import { describe, expect, it } from "vitest";
import { createTaggedCache } from "./boundedInvalidation.js";

function filled(n) {
  const cache = createTaggedCache();
  for (let i = 0; i < n; i += 1) cache.set(`k${i}`, i, ["course"]);
  cache.set("other", 1, ["user"]);
  return cache;
}

describe("bounded cache invalidation (#1264)", () => {
  it("removes at most maxPerCall keys per call and reports what remains", () => {
    const cache = filled(10);
    const first = cache.invalidateByTag("course", { maxPerCall: 4 });
    expect(first).toEqual({ removed: 4, remaining: 6, done: false });
    expect(cache.size).toBe(7);
  });

  it("finishes after repeated calls without touching other tags", () => {
    const cache = filled(10);
    let result;
    let calls = 0;
    do {
      result = cache.invalidateByTag("course", { maxPerCall: 4 });
      calls += 1;
    } while (!result.done);
    expect(calls).toBe(3);
    expect(cache.has("other")).toBe(true);
    expect(cache.size).toBe(1);
  });

  it("is a safe no-op for unknown tags and already-clean tags", () => {
    const cache = filled(2);
    expect(cache.invalidateByTag("nope")).toEqual({ removed: 0, remaining: 0, done: true });
    cache.invalidateByTag("course");
    expect(cache.invalidateByTag("course")).toEqual({ removed: 0, remaining: 0, done: true });
  });
});
