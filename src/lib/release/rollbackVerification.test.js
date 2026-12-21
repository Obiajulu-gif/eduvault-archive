import { describe, expect, it } from "vitest";
import { verifyRollback } from "./rollbackVerification.js";

const target = { version: "1.4.0", commit: "abc", enabledFlags: ["a"], migrations: ["001", "002"] };

describe("rollback verification (#1259)", () => {
  it("passes when the observed state matches the target", () => {
    const res = verifyRollback({
      target,
      observed: { version: "1.4.0", commit: "abc", enabledFlags: ["a"], migrations: ["001", "002"], healthy: true },
    });
    expect(res).toEqual({ ok: true, problems: [], manualAction: [] });
  });

  it("reports wrong version, leftover flags and an unhealthy service", () => {
    const res = verifyRollback({
      target,
      observed: { version: "1.5.0", commit: "def", enabledFlags: ["a", "b"], migrations: ["001", "002"], healthy: false },
    });
    expect(res.ok).toBe(false);
    expect(res.problems).toEqual([
      "version is 1.5.0, expected 1.4.0",
      "commit is def, expected abc",
      'flag "b" still enabled',
      "health check failing",
    ]);
  });

  it("flags newer migrations for manual action instead of ignoring them", () => {
    const res = verifyRollback({
      target,
      observed: { version: "1.4.0", commit: "abc", migrations: ["001", "002", "003"], healthy: true },
    });
    expect(res.ok).toBe(true);
    expect(res.manualAction).toEqual(["migration 003 is newer than the target release"]);
  });
});
