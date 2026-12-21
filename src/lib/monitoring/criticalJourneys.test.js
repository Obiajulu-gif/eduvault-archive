import { describe, expect, it } from "vitest";
import { runAllJourneys, runJourney } from "./criticalJourneys.js";

const step = (name, run) => ({ name, run });

describe("critical journey monitoring (#1263)", () => {
  it("runs every step in order on the happy path", async () => {
    const order = [];
    const res = await runJourney({
      name: "purchase",
      steps: [step("login", async () => order.push("login")), step("buy", async () => order.push("buy"))],
    });
    expect(res.ok).toBe(true);
    expect(order).toEqual(["login", "buy"]);
  });

  it("stops at the first failing step and names it", async () => {
    let reached = false;
    const res = await runJourney({
      name: "purchase",
      steps: [
        step("login", async () => {}),
        step("pay", async () => { throw new Error("gateway 502"); }),
        step("receipt", async () => { reached = true; }),
      ],
    });
    expect(res).toMatchObject({ ok: false, failedStep: "pay" });
    expect(res.steps[1].error).toBe("gateway 502");
    expect(reached).toBe(false);
  });

  it("fails a step that hangs", async () => {
    const res = await runJourney({ name: "j", steps: [step("hang", () => new Promise(() => {}))] }, { stepTimeoutMs: 5 });
    expect(res).toMatchObject({ ok: false, failedStep: "hang" });
    expect(res.steps[0].error).toBe("step timed out");
  });

  it("aggregates several journeys", async () => {
    const res = await runAllJourneys([
      { name: "a", steps: [step("s", async () => {})] },
      { name: "b", steps: [step("s", async () => { throw new Error("x"); })] },
    ]);
    expect(res.ok).toBe(false);
    expect(res.results.map((r) => r.ok)).toEqual([true, false]);
  });
});
