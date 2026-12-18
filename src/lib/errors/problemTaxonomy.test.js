import { describe, expect, it } from "vitest";
import { PROBLEM_TAXONOMY, ProblemCategory, toProblemDetails } from "./problemTaxonomy.js";

describe("problem-details taxonomy (#1292)", () => {
  it("maps every category to a distinct, valid status", () => {
    const statuses = Object.values(ProblemCategory).map((c) => PROBLEM_TAXONOMY[c].status);
    expect(new Set(statuses).size).toBe(statuses.length);
    statuses.forEach((s) => expect(s).toBeGreaterThanOrEqual(400));
  });

  it("builds a problem body with a stable type URI", () => {
    const body = toProblemDetails("rate_limited", { detail: "slow down", instance: "/api/x", code: "RL_1" });
    expect(body).toMatchObject({
      type: "https://eduvault.example/problems/rate-limited",
      status: 429,
      retryable: true,
      detail: "slow down",
      instance: "/api/x",
      code: "RL_1",
    });
  });

  it("falls back to internal for unknown categories and hides 5xx detail", () => {
    const body = toProblemDetails("nonsense", { detail: "stack trace here" });
    expect(body.status).toBe(500);
    expect(body.detail).toBeUndefined();
  });

  it("ignores prototype keys as categories", () => {
    expect(toProblemDetails("constructor").status).toBe(500);
  });
});
