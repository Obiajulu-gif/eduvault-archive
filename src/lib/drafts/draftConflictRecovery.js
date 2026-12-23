/**
 * Conflict-aware multi-tab draft editing recovery (#1275).
 *
 * Draft autosave (#340) used to be last-writer-wins in two places: the
 * `eduvault:draft:<id>` localStorage entry and the server draft document. A
 * creator with the upload wizard open in two tabs silently lost whichever
 * tab's edits were saved first, and a tab that crashed with unsaved edits was
 * restored over newer work saved from another tab.
 *
 * This module holds the pure decision logic; `useDraftAutosave` wires it to
 * React, fetch, localStorage and BroadcastChannel.
 *
 *   - Every saved draft carries a monotonically increasing `revision`. A
 *     writer states the revision its edits are based on (`baseRevision`); the
 *     server rejects a stale write with 409 and the current copy.
 *   - `mergeDraftValues` does a field-level three-way merge between the
 *     common base, this tab's value and the other tab's value. Fields changed
 *     on one side only merge silently; a field changed differently on both
 *     sides is a conflict the user resolves.
 *   - The local snapshot remembers the base it was edited from, so a tab
 *     restored after a crash can merge its unsaved edits onto newer work
 *     (`planDraftRestore`) instead of overwriting it.
 *   - Tabs announce saves on a BroadcastChannel so an idle tab adopts newer
 *     work immediately and a busy tab merges before its next save.
 */

export const DRAFT_STORAGE_PREFIX = 'eduvault:draft:';
export const DRAFT_CHANNEL_NAME = 'eduvault:draft-sync:v1';
export const DRAFT_CONFLICT_CODE = 'DRAFT_REVISION_CONFLICT';

export const MERGE_STATUS = Object.freeze({
  UNCHANGED: 'unchanged',
  MERGED: 'merged',
  CONFLICT: 'conflict',
});

export const RESOLUTION = Object.freeze({
  KEEP_LOCAL: 'local',
  USE_REMOTE: 'remote',
});

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(',')}}`;
  }
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

export function draftValuesEqual(a, b) {
  return stable(a) === stable(b);
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * Field-level three-way merge of top-level draft fields.
 *
 * @param {object} params
 * @param {object|null} params.base   Last value both sides agreed on (null when unknown).
 * @param {object} params.local       This tab's value.
 * @param {object} params.remote      The other tab's / server's value.
 * @returns {{status: string, value: object, conflicts: Array<{field: string, base: any, local: any, remote: any}>}}
 *   On conflict, `value` holds the merged non-conflicting fields with the
 *   local side for conflicting ones, so nothing typed in this tab is lost.
 */
export function mergeDraftValues({ base = null, local, remote }) {
  const localValue = asObject(local);
  const remoteValue = asObject(remote);
  if (draftValuesEqual(localValue, remoteValue)) {
    return { status: MERGE_STATUS.UNCHANGED, value: { ...localValue }, conflicts: [] };
  }

  // Without a known base every differing field is a genuine conflict.
  const baseValue = base == null ? null : asObject(base);
  const fields = [...new Set([...Object.keys(localValue), ...Object.keys(remoteValue)])].sort();
  const value = {};
  const conflicts = [];

  for (const field of fields) {
    const l = localValue[field];
    const r = remoteValue[field];
    if (draftValuesEqual(l, r)) {
      if (l !== undefined) value[field] = l;
      continue;
    }
    const b = baseValue ? baseValue[field] : undefined;
    const localChanged = !baseValue || !draftValuesEqual(l, b);
    const remoteChanged = !baseValue || !draftValuesEqual(r, b);
    if (localChanged && remoteChanged) {
      conflicts.push({ field, base: b, local: l, remote: r });
      if (l !== undefined) value[field] = l;
    } else if (localChanged) {
      if (l !== undefined) value[field] = l;
    } else if (r !== undefined) {
      value[field] = r;
    }
  }

  return {
    status: conflicts.length ? MERGE_STATUS.CONFLICT : MERGE_STATUS.MERGED,
    value,
    conflicts,
  };
}

/**
 * Resolve a conflicted merge. `resolution` is either RESOLUTION.KEEP_LOCAL /
 * RESOLUTION.USE_REMOTE for every conflicting field, or a map of
 * field -> 'local' | 'remote'. Fields not listed keep the local value.
 */
export function resolveDraftConflict(merge, resolution = RESOLUTION.KEEP_LOCAL) {
  const value = { ...merge.value };
  for (const conflict of merge.conflicts || []) {
    const choice = typeof resolution === 'string' ? resolution : resolution?.[conflict.field] ?? RESOLUTION.KEEP_LOCAL;
    const picked = choice === RESOLUTION.USE_REMOTE ? conflict.remote : conflict.local;
    if (picked === undefined) delete value[conflict.field];
    else value[conflict.field] = picked;
  }
  return value;
}

/**
 * Decide what a tab should show when it (re)opens a draft.
 *
 * @param {object} params
 * @param {object|null} params.snapshot  Local snapshot `{ value, baseValue, revision }` (null if none).
 * @param {object|null} params.server    Server draft `{ value, revision }` (null if none or unavailable).
 * @returns {{source: 'none'|'local'|'server'|'merged', value: object|null, revision: number,
 *   baseValue: object|null, pendingSave: boolean, conflict: object|null}}
 */
export function planDraftRestore({ snapshot = null, server = null } = {}) {
  const local = snapshot?.value && typeof snapshot.value === 'object' ? snapshot : null;
  const remote = server?.value && typeof server.value === 'object' ? server : null;
  const remoteRevision = Number.isInteger(remote?.revision) ? remote.revision : 0;
  const localRevision = Number.isInteger(local?.revision) ? local.revision : 0;

  if (!local && !remote) {
    return { source: 'none', value: null, revision: 0, baseValue: null, pendingSave: false, conflict: null };
  }
  if (!remote) {
    // Server copy missing (never saved, discarded, or unreachable): local edits win.
    return { source: 'local', value: local.value, revision: localRevision, baseValue: local.baseValue ?? null,
      pendingSave: !draftValuesEqual(local.value, local.baseValue), conflict: null };
  }
  if (!local) {
    return { source: 'server', value: remote.value, revision: remoteRevision, baseValue: remote.value,
      pendingSave: false, conflict: null };
  }

  const unsaved = !draftValuesEqual(local.value, local.baseValue);
  if (remoteRevision <= localRevision) {
    // Nothing newer elsewhere; resume where this browser left off.
    return { source: unsaved ? 'local' : 'server', value: unsaved ? local.value : remote.value,
      revision: remoteRevision, baseValue: unsaved ? local.baseValue ?? remote.value : remote.value,
      pendingSave: unsaved, conflict: null };
  }
  if (!unsaved) {
    return { source: 'server', value: remote.value, revision: remoteRevision, baseValue: remote.value,
      pendingSave: false, conflict: null };
  }

  // Another tab saved newer work while this browser held unsaved edits.
  const merge = mergeDraftValues({ base: local.baseValue ?? null, local: local.value, remote: remote.value });
  return {
    source: 'merged',
    value: merge.value,
    revision: remoteRevision,
    baseValue: remote.value,
    pendingSave: !draftValuesEqual(merge.value, remote.value),
    conflict: merge.status === MERGE_STATUS.CONFLICT ? { ...merge, remote: remote.value } : null,
  };
}

/** Read the local snapshot, tolerating corrupt or legacy (`{ value, savedAt }`) entries. */
export function readDraftSnapshot(storage, draftId) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(DRAFT_STORAGE_PREFIX + draftId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.value !== 'object' || parsed.value === null) return null;
    return {
      value: parsed.value,
      // Legacy snapshots (#340) have no base: their edits may never have reached
      // the server, so treat them as unsaved against an unknown base.
      baseValue: parsed.baseValue === undefined ? null : parsed.baseValue,
      revision: Number.isInteger(parsed.revision) ? parsed.revision : 0,
      savedAt: parsed.savedAt ?? null,
      tabId: typeof parsed.tabId === 'string' ? parsed.tabId : null,
    };
  } catch {
    return null;
  }
}

export function writeDraftSnapshot(storage, draftId, snapshot) {
  if (!storage) return false;
  try {
    storage.setItem(
      DRAFT_STORAGE_PREFIX + draftId,
      JSON.stringify({
        value: snapshot.value,
        baseValue: snapshot.baseValue ?? null,
        revision: Number.isInteger(snapshot.revision) ? snapshot.revision : 0,
        savedAt: snapshot.savedAt ?? new Date().toISOString(),
        tabId: snapshot.tabId ?? null,
      }),
    );
    return true;
  } catch {
    // Quota exceeded or storage disabled: the server copy is still authoritative.
    return false;
  }
}

/** Validate a client-supplied base revision. Returns undefined (legacy write), an integer, or null (invalid). */
export function parseBaseRevision(value) {
  if (value === undefined || value === null) return undefined;
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** Build the message a tab broadcasts after a successful save. */
export function draftSavedMessage({ draftId, tabId, revision, value, savedAt }) {
  return { type: 'draft-saved', draftId, tabId, revision, value, savedAt };
}

/** True when `message` announces a newer save of `draftId` from another tab. */
export function isNewerRemoteSave(message, { draftId, tabId, revision }) {
  return Boolean(
    message &&
      message.type === 'draft-saved' &&
      message.draftId === draftId &&
      message.tabId !== tabId &&
      Number.isInteger(message.revision) &&
      message.revision > revision &&
      message.value &&
      typeof message.value === 'object',
  );
}
