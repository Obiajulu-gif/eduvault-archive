/**
 * Deterministic event ordering after restarts (#1293).
 *
 * Events are totally ordered by (ledger, txIndex, opIndex, eventIndex) with the
 * event id as the final tiebreaker, so replaying the same events from any
 * restart point — in any arrival order — yields the same sequence. Duplicates
 * (same id) are dropped, and events at or before the checkpoint are skipped.
 */
const FIELDS = ["ledger", "txIndex", "opIndex", "eventIndex"];

export function compareEvents(a, b) {
  for (const f of FIELDS) {
    const d = (a[f] ?? 0) - (b[f] ?? 0);
    if (d !== 0) return d;
  }
  return String(a.id).localeCompare(String(b.id));
}

export function orderEvents(events, checkpoint = null) {
  const seen = new Set();
  const unique = [];
  for (const e of events) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    unique.push(e);
  }
  const ordered = unique.sort(compareEvents);
  return checkpoint ? ordered.filter((e) => compareEvents(e, checkpoint) > 0) : ordered;
}
