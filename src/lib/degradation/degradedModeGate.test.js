import { describe, expect, it } from "vitest";
import { AuthorizationError, DEGRADED, createDegradedModeGate } from "./degradedModeGate.js";

describe("degraded mode gate (#1289)", () => {
  it("returns the live value on the normal path", async () => {
    const gate = createDegradedModeGate();
    const res = await gate.runWithDegradation("ipfs", async () => "live", { fallback: () => "cached" });
    expect(res).toMatchObject({ status: DEGRADED.OK, value: "live" });
  });

  it("serves the fallback and skips the call while the gate is open, then retries", async () => {
    let clock = 0;
    const gate = createDegradedModeGate({ now: () => clock, retryAfterMs: 100 });
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      throw new Error("down");
    };
    const first = await gate.runWithDegradation("ipfs", flaky, { fallback: () => "cached" });
    expect(first).toMatchObject({ status: DEGRADED.DEGRADED, value: "cached" });

    const second = await gate.runWithDegradation("ipfs", flaky, { fallback: () => "cached" });
    expect(second.skippedCall).toBe(true);
    expect(calls).toBe(1);

    clock = 101; // retry window elapsed: the real call is attempted again and recovers
    const recovered = await gate.runWithDegradation("ipfs", async () => "live", { fallback: () => "cached" });
    expect(recovered.status).toBe(DEGRADED.OK);
    expect(gate.isDegraded("ipfs")).toBe(false);
  });

  it("never masks authorization failures or services without a fallback", async () => {
    const gate = createDegradedModeGate();
    await expect(
      gate.runWithDegradation("auth", async () => { throw new AuthorizationError("no"); }, { fallback: () => "x" }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    await expect(
      gate.runWithDegradation("db", async () => { throw new Error("down"); }),
    ).rejects.toThrow("down");
  });

  it("treats a timeout as an outage", async () => {
    const gate = createDegradedModeGate();
    const res = await gate.runWithDegradation("slow", () => new Promise(() => {}), {
      fallback: () => "cached",
      timeoutMs: 5,
    });
    expect(res.status).toBe(DEGRADED.DEGRADED);
  });
});
