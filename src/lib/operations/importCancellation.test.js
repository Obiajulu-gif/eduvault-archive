import { describe, expect, it } from "vitest";
import { ImportState, canCancelImport, runCancellableImport } from "./importCancellation.js";

describe("safe import cancellation (#1291)", () => {
  it("completes when never cancelled", async () => {
    const store = [];
    const res = await runCancellableImport({
      batches: [1, 2, 3],
      apply: async (b) => store.push(b),
      rollback: async () => {},
    });
    expect(res).toMatchObject({ state: ImportState.COMPLETED, applied: 3 });
    expect(store).toEqual([1, 2, 3]);
  });

  it("rolls applied batches back newest-first when cancelled between batches", async () => {
    const controller = new AbortController();
    const store = [];
    const undone = [];
    const res = await runCancellableImport({
      batches: [1, 2, 3, 4],
      signal: controller.signal,
      apply: async (b) => {
        store.push(b);
        if (b === 2) controller.abort();
      },
      rollback: async (b) => {
        undone.push(b);
        store.splice(store.indexOf(b), 1);
      },
    });
    expect(res.state).toBe(ImportState.CANCELLED);
    expect(undone).toEqual([2, 1]);
    expect(store).toEqual([]);
  });

  it("rolls back on failure and reports rollback errors instead of throwing", async () => {
    const res = await runCancellableImport({
      batches: [1, 2, 3],
      apply: async (b) => {
        if (b === 3) throw new Error("boom");
      },
      rollback: async (b) => {
        if (b === 2) throw new Error("undo failed");
      },
    });
    expect(res).toMatchObject({ state: ImportState.FAILED, error: "boom" });
    expect(res.rollbackErrors).toEqual([{ batch: 2, error: "undo failed" }]);
  });

  it("only the requester or an admin may cancel", () => {
    const job = { requestedBy: "u1" };
    expect(canCancelImport(job, { id: "u1", role: "user" })).toBe(true);
    expect(canCancelImport(job, { id: "u2", role: "admin" })).toBe(true);
    expect(canCancelImport(job, { id: "u2", role: "user" })).toBe(false);
    expect(canCancelImport(job, null)).toBe(false);
  });
});
