const ALLOWED_TRANSITIONS = {
  pending: new Set(["active", "cancelled"]),
  active: new Set(["archived", "disputed"]),
  disputed: new Set(["active", "archived"]),
  archived: new Set([]),
  cancelled: new Set([]),
};

/**
 * Deterministically replays concurrent state-change events ordered by (seq, eventId).
 */
export function replayStateChanges(initialState = { status: "pending", version: 0 }, events = []) {
  const ordered = [...events].sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    return String(a.eventId).localeCompare(String(b.eventId));
  });

  const seen = new Set();
  const state = { ...initialState };
  const applied = [];
  const rejected = [];

  for (const ev of ordered) {
    if (seen.has(ev.eventId)) {
      rejected.push({ eventId: ev.eventId, reason: "duplicate_retry" });
      continue;
    }
    seen.add(ev.eventId);

    if (ev.actorRole !== "admin" && ev.actorRole !== "system") {
      rejected.push({ eventId: ev.eventId, reason: "unauthorized" });
      continue;
    }

    const allowed = ALLOWED_TRANSITIONS[state.status] ?? new Set();
    if (!allowed.has(ev.nextStatus)) {
      rejected.push({ eventId: ev.eventId, reason: "invalid_transition" });
      continue;
    }

    state.status = ev.nextStatus;
    state.version += 1;
    applied.push(ev.eventId);
  }

  return { state, applied, rejected };
}
