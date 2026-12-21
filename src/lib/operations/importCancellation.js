/**
 * Safe cancellation for background imports (#1291).
 *
 * An import is processed in batches. Cancellation is cooperative: it is checked
 * between batches, never mid-batch, so a batch is either fully applied or not
 * at all. On cancel, every applied batch is rolled back (newest first) so the
 * store ends up exactly as it was; only the requester or an admin may cancel.
 *
 * Rollback failures are collected, not thrown, so one bad undo cannot strand
 * the rest; the result reports `rollbackErrors` for manual recovery.
 */
export const ImportState = Object.freeze({
  COMPLETED: "completed",
  CANCELLED: "cancelled",
  FAILED: "failed",
});

export function canCancelImport(importJob, actor) {
  return Boolean(actor) && (actor.role === "admin" || actor.id === importJob.requestedBy);
}

export async function runCancellableImport({ batches, apply, rollback, signal }) {
  const applied = [];
  const undo = async () => {
    const rollbackErrors = [];
    for (const batch of applied.reverse()) {
      try {
        await rollback(batch);
      } catch (err) {
        rollbackErrors.push({ batch, error: err.message });
      }
    }
    return rollbackErrors;
  };

  for (const batch of batches) {
    if (signal?.aborted) {
      return { state: ImportState.CANCELLED, applied: 0, rollbackErrors: await undo() };
    }
    try {
      await apply(batch);
      applied.push(batch);
    } catch (err) {
      const rollbackErrors = await undo();
      return { state: ImportState.FAILED, error: err.message, applied: 0, rollbackErrors };
    }
  }
  return { state: ImportState.COMPLETED, applied: applied.length, rollbackErrors: [] };
}
