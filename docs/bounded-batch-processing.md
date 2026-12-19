# Bounded Batch Processing for Large Collections (#1278)

`src/lib/operations/boundedBatchProcessor.js` provides a cursor-paginated,
checkpoint-resumable batch execution engine with hard ceilings on page size,
batches per invocation, concurrency, retries, and failure budgets.

Implementation: `src/lib/operations/boundedBatchProcessor.js`
Tests: `src/lib/operations/boundedBatchProcessor.test.js`

## Hard Bounds

| Parameter | Default | Hard Ceiling |
| --- | --- | --- |
| `batchSize` | `100` | `500` |
| `maxBatches` | `50` | `1000` |
| `concurrency` | `5` | `20` |
| `maxRetries` | `3` | `10` |
| `maxFailures` | `25` | Positive integer |

Out-of-range values fail fast with `VALIDATION_FAILED` (400) so callers cannot
trigger unbounded full-collection scans.

## Authorization

- **Run / Resume**: `admin`, `operator`, `maintainer`, `system`, `worker`, or
  permissions `batch:run`, `operations:manage`, `*`.
- **Rollback**: `admin`, `maintainer`, `system`, or permissions
  `operations:manage`, `*`.

## Edge Cases, Recovery, and Rollback

1. **Oversized pages**: Even if a `fetchPage` implementation returns more than
   `batchSize` documents, the processor slices the page to `batchSize`.
2. **Cursor stagnation**: If a page reports `hasMore: true` while returning the
   same cursor, the job aborts immediately with `abortReason: "cursor_stagnation"`
   instead of infinite-looping.
3. **Checkpoint pause & resume**: When `maxBatches` is reached before the
   collection finishes, the job returns `status: "paused_limit_reached"`,
   `done: false`, and a serializable `checkpoint` (including cursor and recent
   `processedIds` for idempotent deduplication on resume).
4. **Transient retries vs dead-lettering**: Errors with `retryable: true` are
   retried up to `maxRetries` times; permanent errors are recorded in `failed`
   without crashing the entire batch unless `maxFailures` is reached.
5. **Abort & rollback**: When `maxFailures` is exceeded or `AbortSignal` fires
   and `rollbackOnAbort: true`, completed items are rolled back in reverse order
   via `rollbackItem` and any rollback failures are reported explicitly. Manual
   rollback is also available via `rollbackBatchResults`.

## Migration Plan

Existing single-shot scripts and API handlers are untouched. Large collection
maintenance jobs (catalog re-indexing, backfills, archive sweeps) can migrate
incrementally by wrapping their cursor query in `fetchPage({ cursor, limit })`
and passing their per-document handler as `processItem`.
