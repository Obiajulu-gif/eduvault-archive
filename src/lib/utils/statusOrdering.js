/**
 * Deterministic ordering for mixed-status lists (#1256).
 *
 * Items are ranked by a fixed status priority, then newest first by
 * `updatedAt`, then by id, so the same data always renders in the same order
 * no matter how the database returned it. Unknown statuses sort last (stable,
 * by name) instead of throwing or jumping around.
 */
export const STATUS_PRIORITY = Object.freeze(["pending", "active", "review", "approved", "rejected", "archived"]);

function rank(status) {
  const i = STATUS_PRIORITY.indexOf(status);
  return i === -1 ? STATUS_PRIORITY.length : i;
}

export function compareByStatus(a, b) {
  const byRank = rank(a.status) - rank(b.status);
  if (byRank !== 0) return byRank;
  if (rank(a.status) === STATUS_PRIORITY.length && a.status !== b.status) {
    return String(a.status).localeCompare(String(b.status));
  }
  const byDate = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
  if (byDate !== 0) return byDate;
  return String(a.id).localeCompare(String(b.id));
}

export function sortMixedStatus(items) {
  return [...items].sort(compareByStatus);
}
