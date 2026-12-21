import { describe, expect, it } from "vitest";
import { createIdempotencyGuard } from "../../src/lib/utils/idempotencyGuard.js";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

describe("duplicate submission concurrency (#1265)", () => {
  it("runs the handler once for 25 simultaneous identical submissions", async () => {
    const once = createIdempotencyGuard();
    let runs = 0;
    const handler = async () => {
      runs += 1;
      await delay(10);
      return { orderId: "o1" };
    };
    const results = await Promise.all(Array.from({ length: 25 }, () => once("buy:u1:c1", handler)));
    expect(runs).toBe(1);
    expect(new Set(results.map((r) => r.orderId)).size).toBe(1);
  });

  it("serves later duplicates from the stored result until the ttl passes", async () => {
    let clock = 0;
    const once = createIdempotencyGuard({ ttlMs: 100, now: () => clock });
    let runs = 0;
    const handler = async () => ++runs;
    expect(await once("k", handler)).toBe(1);
    expect(await once("k", handler)).toBe(1);
    clock = 101;
    expect(await once("k", handler)).toBe(2);
  });

  it("does not cache failures, so a retry can succeed", async () => {
    const once = createIdempotencyGuard();
    let attempt = 0;
    const handler = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("transient");
      return "ok";
    };
    await expect(once("k", handler)).rejects.toThrow("transient");
    await expect(once("k", handler)).resolves.toBe("ok");
  });

  it("keeps different keys independent", async () => {
    const once = createIdempotencyGuard();
    const [a, b] = await Promise.all([once("a", async () => 1), once("b", async () => 2)]);
    expect([a, b]).toEqual([1, 2]);
  });
});
