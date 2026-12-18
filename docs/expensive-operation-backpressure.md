# Bounded queue backpressure for expensive request-path operations (#1233)

`src/lib/queue/expensiveOperationGate.js` bounds how many expensive operations
an instance runs at once and how many callers may wait for one. It protects the
HTTP request path; the existing modules cover other layers:

| Module | Decides |
| --- | --- |
| `src/lib/queue/boundedBackpressure.js` (#984) | whether a background job may be **enqueued** |
| `src/lib/workers/boundedConcurrencyRunner.js` (#1118) | when an admitted worker job **runs** in-process |
| `src/lib/queue/expensiveOperationGate.js` (#1233) | whether an **HTTP request** may start an expensive operation now, wait, or be told to retry |

## Where it is used

| Operation | Route | Defaults |
| --- | --- | --- |
| `learner-export` | `GET /api/learner-export` | 2 running, 10 waiting, 1 per caller, 10 s wait. Override with `LEARNER_EXPORT_MAX_CONCURRENT`, `LEARNER_EXPORT_MAX_QUEUED`, `LEARNER_EXPORT_QUEUE_TIMEOUT_MS`. |
| `support-evidence-export` | `GET /api/support/cases/export` | 2 running, 8 waiting, 1 per caller, 10 s wait |

To protect another route, authenticate and authorize first, then wrap only the
expensive part:

```js
const gate = getExpensiveOperationGate('my-operation', { maxConcurrent: 2, maxQueued: 10 });
try {
  const result = await gate.run({ principal: userId, signal: request.signal, task: () => buildIt() });
  return NextResponse.json(result);
} catch (error) {
  const busy = describeBackpressureRejection(error);
  if (busy) return NextResponse.json(busy.body, { status: busy.status, headers: busy.headers });
  throw error;
}
```

## Behaviour

| Situation | Result | HTTP |
| --- | --- | --- |
| Free slot and nobody waiting | Runs now | — |
| All slots busy, queue has room | Waits in FIFO order | — |
| Queue full | `EXPENSIVE_OPERATION_QUEUE_FULL`, retryable | 429 + `Retry-After` |
| Waited longer than `queueTimeoutMs` | `EXPENSIVE_OPERATION_QUEUE_TIMEOUT`, retryable; the waiter is removed and never runs | 503 + `Retry-After` |
| Caller already holds `maxPerPrincipal` slots or places | `EXPENSIVE_OPERATION_PRINCIPAL_LIMIT`, retryable | 429 + `Retry-After` |
| No authenticated principal | `EXPENSIVE_OPERATION_UNAUTHENTICATED`; never takes capacity | 401 |
| Request aborted while waiting (client disconnect) | `EXPENSIVE_OPERATION_ABORTED`; leaves the queue without running | 499 (client is gone) |
| Gate closed (shutdown, tests) | `EXPENSIVE_OPERATION_CLOSED`; waiters rejected, running tasks finish | 503 |
| Task throws | Error propagates unchanged; the slot is released and the next waiter starts | route's own mapping |

`Retry-After` is the time the current backlog needs to drain through the slots,
estimated from a moving average of recent task durations and clamped to
1–120 s. Response bodies never include queue depth or capacity.

## Edge cases

- **Per instance, not per cluster.** Each server process has its own gates.
  Total concurrency is `instances × maxConcurrent`. Size the limits for the
  smallest instance; the existing per-route rate limits still apply first.
- **Fairness.** `maxPerPrincipal` counts running and waiting places together.
  A caller who double-clicks gets a 429 for the second request instead of
  holding two places.
- **Immediate retry.** A slot is released before the caller's promise settles,
  so a retry issued as soon as a response arrives is not refused by the
  caller's own previous request.
- **Configuration.** The first call to `getExpensiveOperationGate(name, …)`
  fixes the options for that process. Changing the environment variables needs
  a restart.

## Recovery and rollback

- No state is persisted. Restarting an instance resets its gates. A stuck task
  holds at most one slot; the other slots keep serving.
- If limits are too tight (many 429s), raise the `LEARNER_EXPORT_*` variables
  and restart. To remove the gate from a route, revert the `gate.run` wrapper.
  The route then runs the task directly as before (#1233). No data migration is
  involved.
- Existing response contracts are unchanged for requests that are admitted.
  The only new responses are the 429/503 rejections above, and they use the
  route's existing error envelope.

## Tests

- `tests/backend/expensive-operation-gate.test.mjs`: normal, queueing,
  shedding, timeout, abort, failure release, retry, Retry-After bounds,
  anonymous callers and the per-principal limit.
- `src/app/api/__tests__/expensiveExportBackpressure.route.test.js`: both
  routes return 429 + `Retry-After` under load, succeed on retry and keep their
  existing error mapping.
