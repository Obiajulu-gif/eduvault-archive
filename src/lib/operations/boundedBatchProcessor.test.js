import { describe, expect, it } from "vitest";
import {
  MAX_BATCH_SIZE,
  rollbackBatchResults,
  runBoundedBatchJob,
} from "./boundedBatchProcessor.js";

function createPaginatedSource(totalItems) {
  const items = Array.from({ length: totalItems }, (_, index) => ({
    id: `doc-${index + 1}`,
    value: index + 1,
  }));

  return async function fetchPage({ cursor, limit }) {
    const start = cursor === null ? 0 : Number(cursor);
    const slice = items.slice(start, start + limit);
    const nextIndex = start + slice.length;
    const hasMore = nextIndex < items.length;
    return {
      items: slice,
      nextCursor: hasMore ? nextIndex : null,
      hasMore,
    };
  };
}

describe("bounded batch processing for large collections (#1278)", () => {
  it("processes a collection in bounded batches while respecting max concurrency", async () => {
    let active = 0;
    let peakConcurrency = 0;
    const seen = [];

    const result = await runBoundedBatchJob({
      actor: { id: "worker-1", role: "worker" },
      fetchPage: createPaginatedSource(25),
      batchSize: 10,
      maxBatches: 5,
      concurrency: 3,
      processItem: async (item) => {
        active += 1;
        peakConcurrency = Math.max(peakConcurrency, active);
        await Promise.resolve();
        seen.push(item.id);
        active -= 1;
        return item.value * 2;
      },
    });

    expect(result.status).toBe("completed");
    expect(result.done).toBe(true);
    expect(result.batchesProcessed).toBe(3);
    expect(result.processedCount).toBe(25);
    expect(result.failedCount).toBe(0);
    expect(peakConcurrency).toBeLessThanOrEqual(3);
    expect(seen).toHaveLength(25);
  });

  it("pauses at maxBatches and resumes cleanly from the saved checkpoint", async () => {
    const fetchPage = createPaginatedSource(14);
    const processed = [];
    const checkpoints = [];

    const firstRun = await runBoundedBatchJob({
      actor: { id: "op-1", role: "operator" },
      fetchPage,
      batchSize: 5,
      maxBatches: 2,
      concurrency: 2,
      saveCheckpoint: async (cp) => checkpoints.push(cp),
      processItem: async (item) => {
        processed.push(item.id);
        return item.id;
      },
    });

    expect(firstRun.status).toBe("paused_limit_reached");
    expect(firstRun.done).toBe(false);
    expect(firstRun.processedCount).toBe(10);
    expect(checkpoints).toHaveLength(2);

    const secondRun = await runBoundedBatchJob({
      actor: { id: "op-1", role: "operator" },
      fetchPage,
      checkpoint: firstRun.checkpoint,
      batchSize: 5,
      maxBatches: 5,
      concurrency: 2,
      processItem: async (item) => {
        processed.push(item.id);
        return item.id;
      },
    });

    expect(secondRun.status).toBe("completed");
    expect(secondRun.done).toBe(true);
    expect(secondRun.processedCount).toBe(4);
    expect(processed).toHaveLength(14);
  });

  it("enforces authorization and rejects unbounded batch parameters", async () => {
    await expect(
      runBoundedBatchJob({
        actor: null,
        fetchPage: createPaginatedSource(5),
        processItem: async () => {},
      })
    ).rejects.toThrow(/Authentication is required/);

    await expect(
      runBoundedBatchJob({
        actor: { id: "student-1", role: "learner" },
        fetchPage: createPaginatedSource(5),
        processItem: async () => {},
      })
    ).rejects.toThrow(/not authorized/);

    await expect(
      runBoundedBatchJob({
        actor: { id: "admin-1", role: "admin" },
        fetchPage: createPaginatedSource(5),
        batchSize: MAX_BATCH_SIZE + 1,
        processItem: async () => {},
      })
    ).rejects.toThrow(/batchSize must be an integer/);

    await expect(
      rollbackBatchResults({
        actor: { id: "worker-1", role: "worker" },
        completed: [],
        rollbackItem: async () => {},
      })
    ).rejects.toThrow(/not authorized/);
  });

  it("retries transient item errors, dead-letters permanent errors, and stops stagnant cursors", async () => {
    const attemptsById = new Map();

    const summary = await runBoundedBatchJob({
      actor: { id: "admin-1", role: "admin" },
      fetchPage: createPaginatedSource(5),
      batchSize: 5,
      maxBatches: 2,
      concurrency: 2,
      maxRetries: 3,
      maxFailures: 5,
      processItem: async (item) => {
        const count = (attemptsById.get(item.id) || 0) + 1;
        attemptsById.set(item.id, count);
        if (item.id === "doc-2" && count === 1) {
          const err = new Error("transient lock timeout");
          err.retryable = true;
          throw err;
        }
        if (item.id === "doc-4") {
          throw new Error("invalid schema");
        }
        return item.id;
      },
    });

    expect(summary.status).toBe("completed");
    expect(summary.processedCount).toBe(4);
    expect(summary.retriedCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.failed[0]).toMatchObject({
      itemId: "doc-4",
      error: "invalid schema",
      attempts: 1,
    });

    const stagnant = await runBoundedBatchJob({
      actor: { id: "admin-1", role: "admin" },
      fetchPage: async ({ cursor }) => ({
        items: [{ id: "doc-1" }],
        nextCursor: cursor,
        hasMore: true,
      }),
      batchSize: 5,
      maxBatches: 5,
      processItem: async () => "ok",
    });

    expect(stagnant.status).toBe("aborted");
    expect(stagnant.abortReason).toBe("cursor_stagnation");
  });

  it("aborts and rolls back completed items in reverse order when failure budget is exceeded", async () => {
    const rolledBackOrder = [];

    const summary = await runBoundedBatchJob({
      actor: { id: "admin-1", role: "admin" },
      fetchPage: createPaginatedSource(6),
      batchSize: 3,
      maxBatches: 5,
      concurrency: 1,
      maxFailures: 1,
      rollbackOnAbort: true,
      processItem: async (item) => {
        if (item.id === "doc-3") {
          throw new Error("corrupt record");
        }
        return item.id;
      },
      rollbackItem: async (entry) => {
        rolledBackOrder.push(entry.itemId);
      },
    });

    expect(summary.status).toBe("aborted");
    expect(summary.abortReason).toBe("max_failures_exceeded");
    expect(summary.rolledBack).toBe(true);
    expect(summary.rolledBackCount).toBe(2);
    expect(rolledBackOrder).toEqual(["doc-2", "doc-1"]);

    const manualRollbackOrder = [];
    const manual = await rollbackBatchResults({
      actor: { id: "admin-1", role: "admin" },
      completed: [{ itemId: "a" }, { itemId: "b" }],
      rollbackItem: async (entry) => {
        manualRollbackOrder.push(entry.itemId);
      },
    });
    expect(manual).toEqual({ rolledBackCount: 2, rollbackFailures: [] });
    expect(manualRollbackOrder).toEqual(["b", "a"]);
  });
});
