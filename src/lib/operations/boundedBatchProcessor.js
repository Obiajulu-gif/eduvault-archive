/**
 * Bounded batch processing for large collections (#1278).
 *
 * Prevents unbounded memory growth, long-running locks, and runaway retries
 * when scanning or mutating large collections (materials, entitlements, audit
 * records, search projections). Every run enforces strict ceilings on page
 * size, batches per invocation, in-flight concurrency, per-item retries, and
 * failure budgets, while emitting a resumable checkpoint after each batch.
 */

export const DEFAULT_BATCH_SIZE = 100;
export const MAX_BATCH_SIZE = 500;
export const DEFAULT_MAX_BATCHES_PER_RUN = 50;
export const MAX_BATCHES_PER_RUN = 1000;
export const DEFAULT_CONCURRENCY = 5;
export const MAX_CONCURRENCY = 20;
export const DEFAULT_MAX_RETRIES = 3;
export const MAX_RETRIES = 10;
export const DEFAULT_MAX_FAILURES = 25;

const RUN_ROLES = new Set(["admin", "operator", "maintainer", "system", "worker"]);
const ROLLBACK_ROLES = new Set(["admin", "maintainer", "system"]);

function createBatchError(code, message, statusCode, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  err.details = details;
  return err;
}

/**
 * Enforce authorization for running, resuming, or rolling back bounded batch
 * jobs.
 */
export function assertBatchProcessorAccess({ actor, action = "run" }) {
  if (!actor || typeof actor !== "object") {
    throw createBatchError(
      "AUTH_UNAUTHENTICATED",
      "Authentication is required to execute bounded batch jobs.",
      401,
      { action }
    );
  }

  const role = String(actor.role || "").trim().toLowerCase();
  const permissions = Array.isArray(actor.permissions) ? actor.permissions : [];

  if (permissions.includes("*") || permissions.includes("operations:manage")) {
    return true;
  }

  if (action === "rollback") {
    if (ROLLBACK_ROLES.has(role)) {
      return true;
    }
  } else if (action === "run" || action === "resume") {
    if (RUN_ROLES.has(role) || permissions.includes("batch:run")) {
      return true;
    }
  }

  throw createBatchError(
    "AUTH_FORBIDDEN",
    `Actor is not authorized to perform bounded batch "${action}" action.`,
    403,
    { action, role: role || null }
  );
}

/**
 * Validate and clamp/enforce hard upper bounds on batch execution parameters.
 * Rejects out-of-range values rather than silently accepting unbounded work.
 */
export function normalizeBatchOptions({
  batchSize = DEFAULT_BATCH_SIZE,
  maxBatches = DEFAULT_MAX_BATCHES_PER_RUN,
  concurrency = DEFAULT_CONCURRENCY,
  maxRetries = DEFAULT_MAX_RETRIES,
  maxFailures = DEFAULT_MAX_FAILURES,
} = {}) {
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > MAX_BATCH_SIZE
  ) {
    throw createBatchError(
      "VALIDATION_FAILED",
      `batchSize must be an integer between 1 and ${MAX_BATCH_SIZE}.`,
      400,
      { field: "batchSize", max: MAX_BATCH_SIZE }
    );
  }

  if (
    !Number.isInteger(maxBatches) ||
    maxBatches < 1 ||
    maxBatches > MAX_BATCHES_PER_RUN
  ) {
    throw createBatchError(
      "VALIDATION_FAILED",
      `maxBatches must be an integer between 1 and ${MAX_BATCHES_PER_RUN}.`,
      400,
      { field: "maxBatches", max: MAX_BATCHES_PER_RUN }
    );
  }

  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_CONCURRENCY
  ) {
    throw createBatchError(
      "VALIDATION_FAILED",
      `concurrency must be an integer between 1 and ${MAX_CONCURRENCY}.`,
      400,
      { field: "concurrency", max: MAX_CONCURRENCY }
    );
  }

  if (
    !Number.isInteger(maxRetries) ||
    maxRetries < 1 ||
    maxRetries > MAX_RETRIES
  ) {
    throw createBatchError(
      "VALIDATION_FAILED",
      `maxRetries must be an integer between 1 and ${MAX_RETRIES}.`,
      400,
      { field: "maxRetries", max: MAX_RETRIES }
    );
  }

  if (!Number.isInteger(maxFailures) || maxFailures < 1) {
    throw createBatchError(
      "VALIDATION_FAILED",
      "maxFailures must be a positive integer.",
      400,
      { field: "maxFailures" }
    );
  }

  return { batchSize, maxBatches, concurrency, maxRetries, maxFailures };
}

function resolveItemId(item, fallbackIndex) {
  if (item && typeof item === "object") {
    const candidate = item._id ?? item.id ?? item.materialId ?? item.key;
    if (candidate !== undefined && candidate !== null) {
      return String(candidate);
    }
  }
  return `item-${fallbackIndex}`;
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function lane() {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current], current);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  const lanes = [];
  for (let i = 0; i < workerCount; i += 1) {
    lanes.push(lane());
  }
  await Promise.all(lanes);
  return results;
}

/**
 * Roll back previously completed batch entries in reverse order.
 */
export async function rollbackBatchResults({
  actor,
  completed = [],
  rollbackItem,
}) {
  assertBatchProcessorAccess({ actor, action: "rollback" });

  if (typeof rollbackItem !== "function") {
    throw createBatchError(
      "VALIDATION_FAILED",
      "rollbackItem callback is required to roll back completed batch items.",
      400,
      { field: "rollbackItem" }
    );
  }

  let rolledBackCount = 0;
  const rollbackFailures = [];

  for (let i = completed.length - 1; i >= 0; i -= 1) {
    const entry = completed[i];
    try {
      await rollbackItem(entry);
      rolledBackCount += 1;
    } catch (err) {
      rollbackFailures.push({
        itemId: entry.itemId,
        error: err?.message || "rollback_failed",
      });
    }
  }

  return { rolledBackCount, rollbackFailures };
}

/**
 * Execute a bounded, resumable batch job over a cursor-paginated collection.
 */
export async function runBoundedBatchJob({
  actor,
  fetchPage,
  processItem,
  rollbackItem = null,
  checkpoint = null,
  saveCheckpoint = null,
  batchSize = DEFAULT_BATCH_SIZE,
  maxBatches = DEFAULT_MAX_BATCHES_PER_RUN,
  concurrency = DEFAULT_CONCURRENCY,
  maxRetries = DEFAULT_MAX_RETRIES,
  maxFailures = DEFAULT_MAX_FAILURES,
  rollbackOnAbort = false,
  signal = null,
}) {
  assertBatchProcessorAccess({
    actor,
    action: checkpoint ? "resume" : "run",
  });

  if (typeof fetchPage !== "function") {
    throw createBatchError(
      "VALIDATION_FAILED",
      "fetchPage callback is required.",
      400,
      { field: "fetchPage" }
    );
  }
  if (typeof processItem !== "function") {
    throw createBatchError(
      "VALIDATION_FAILED",
      "processItem callback is required.",
      400,
      { field: "processItem" }
    );
  }

  const bounds = normalizeBatchOptions({
    batchSize,
    maxBatches,
    concurrency,
    maxRetries,
    maxFailures,
  });

  let cursor = checkpoint?.cursor ?? null;
  const seenIds = new Set(
    Array.isArray(checkpoint?.processedIds) ? checkpoint.processedIds : []
  );

  let batchesProcessed = 0;
  let processedCount = 0;
  let skippedCount = 0;
  let retriedCount = 0;
  const completed = [];
  const failed = [];
  let done = false;
  let status = "completed";
  let abortReason = null;

  async function processSingleItem(item, globalIndex) {
    const itemId = resolveItemId(item, globalIndex);
    if (seenIds.has(itemId)) {
      skippedCount += 1;
      return { outcome: "skipped", itemId };
    }

    let attempt = 0;
    while (attempt < bounds.maxRetries) {
      attempt += 1;
      try {
        const result = await processItem(item, { itemId, attempt });
        seenIds.add(itemId);
        processedCount += 1;
        if (attempt > 1) {
          retriedCount += 1;
        }
        const entry = { itemId, item, result, attempts: attempt };
        completed.push(entry);
        return { outcome: "processed", entry };
      } catch (err) {
        if (!err?.retryable || attempt >= bounds.maxRetries) {
          const failure = {
            itemId,
            error: err?.message || "processing_failed",
            attempts: attempt,
          };
          failed.push(failure);
          return { outcome: "failed", failure };
        }
      }
    }
    return { outcome: "failed", itemId };
  }

  while (batchesProcessed < bounds.maxBatches) {
    if (signal?.aborted) {
      status = "aborted";
      abortReason = "signal_aborted";
      break;
    }

    const page = await fetchPage({ cursor, limit: bounds.batchSize });
    const rawItems = Array.isArray(page?.items) ? page.items : [];
    const items = rawItems.slice(0, bounds.batchSize);
    const hasMore = Boolean(page?.hasMore);
    const nextCursor = page?.nextCursor ?? null;

    if (items.length === 0) {
      done = !hasMore;
      if (hasMore && nextCursor === cursor) {
        status = "aborted";
        abortReason = "cursor_stagnation";
      }
      break;
    }

    const batchOffset = batchesProcessed * bounds.batchSize;
    await runWithConcurrency(items, bounds.concurrency, (item, localIdx) =>
      processSingleItem(item, batchOffset + localIdx)
    );

    batchesProcessed += 1;

    if (hasMore && nextCursor === cursor) {
      status = "aborted";
      abortReason = "cursor_stagnation";
      break;
    }

    cursor = nextCursor;

    const currentCheckpoint = {
      cursor,
      batchesProcessed,
      processedCount,
      failedCount: failed.length,
      processedIds: [...seenIds].slice(-bounds.batchSize * 2),
      updatedAt: new Date().toISOString(),
    };

    if (typeof saveCheckpoint === "function") {
      await saveCheckpoint(currentCheckpoint);
    }

    if (failed.length >= bounds.maxFailures) {
      status = "aborted";
      abortReason = "max_failures_exceeded";
      break;
    }

    if (!hasMore || cursor === null) {
      done = true;
      break;
    }
  }

  if (!done && status === "completed") {
    status = "paused_limit_reached";
  }

  let rolledBack = false;
  let rolledBackCount = 0;
  let rollbackFailures = [];

  if (
    status === "aborted" &&
    rollbackOnAbort &&
    typeof rollbackItem === "function" &&
    completed.length > 0
  ) {
    rolledBack = true;
    for (let i = completed.length - 1; i >= 0; i -= 1) {
      const entry = completed[i];
      try {
        await rollbackItem(entry);
        rolledBackCount += 1;
      } catch (err) {
        rollbackFailures.push({
          itemId: entry.itemId,
          error: err?.message || "rollback_failed",
        });
      }
    }
  }

  const finalCheckpoint = {
    cursor,
    batchesProcessed,
    processedCount,
    failedCount: failed.length,
    processedIds: [...seenIds].slice(-bounds.batchSize * 2),
    status,
    done,
    updatedAt: new Date().toISOString(),
  };

  return {
    status,
    done,
    abortReason,
    batchesProcessed,
    processedCount,
    skippedCount,
    failedCount: failed.length,
    retriedCount,
    completed,
    failed,
    checkpoint: finalCheckpoint,
    rolledBack,
    rolledBackCount,
    rollbackFailures,
  };
}
