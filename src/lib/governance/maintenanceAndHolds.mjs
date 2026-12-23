export function checkPublicSchemaCompatibility(payload, requiredFields) {
  const missing = requiredFields.filter((f) => !(f in payload));
  return {
    compatible: missing.length === 0,
    missing,
  };
}

export class RetentionHoldManager {
  constructor() {
    this.holds = new Map();
    this.auditEvents = [];
  }

  placeHold(recordId, actor, reason, atIso) {
    const hold = { recordId, active: true, reason, placedBy: actor, placedAtIso: atIso };
    this.holds.set(recordId, hold);
    this.auditEvents.push({ type: "hold_placed", recordId, actor, atIso });
    return hold;
  }

  releaseHold(recordId, actor, atIso) {
    const hold = this.holds.get(recordId);
    if (!hold || !hold.active) throw new Error(`No active hold for ${recordId}`);
    const updated = { ...hold, active: false, releasedBy: actor, releasedAtIso: atIso };
    this.holds.set(recordId, updated);
    this.auditEvents.push({ type: "hold_released", recordId, actor, atIso });
    return updated;
  }

  canDelete(recordId) {
    return !this.holds.get(recordId)?.active;
  }
}

export function detectDuplicatesForReversibleMerge(records, keyFn) {
  const groups = new Map();
  for (const r of records) {
    const key = keyFn(r);
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  return Array.from(groups.entries())
    .filter(([, list]) => list.length > 1)
    .map(([key, items]) => ({
      key,
      primaryId: items[0].id,
      duplicateIds: items.slice(1).map((x) => x.id),
      reversibleToken: `undo_${key}_${items.length}`,
    }));
}

export function runMaintenanceJob({ items, shouldDelete, dryRun = true }) {
  const candidates = items.filter(shouldDelete);
  if (dryRun) {
    return { dryRun: true, wouldDeleteCount: candidates.length, deletedIds: [] };
  }
  return {
    dryRun: false,
    wouldDeleteCount: candidates.length,
    deletedIds: candidates.map((c) => c.id),
  };
}
