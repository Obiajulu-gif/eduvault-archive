"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  DRAFT_CHANNEL_NAME,
  draftSavedMessage,
  draftValuesEqual,
  isNewerRemoteSave,
  MERGE_STATUS,
  mergeDraftValues,
  planDraftRestore,
  readDraftSnapshot,
  resolveDraftConflict,
  writeDraftSnapshot,
} from "@/lib/drafts/draftConflictRecovery";

/**
 * Creator resource draft autosave (issue #340)
 *
 * - Persists draft changes automatically (debounced) to localStorage and, when
 *   an `endpoint` is supplied, to the server.
 * - Surfaces a clear autosave status (`idle` | `saving` | `saved` | `error` | `conflict`).
 * - Restores the draft after a page refresh via the `onRestore` callback.
 * - Surfaces save errors clearly through `error` / `status === "error"`.
 *
 * Multi-tab recovery (issue #1275)
 *
 * - Saves send the revision they are based on; a save that lost a race with
 *   another tab gets the newer copy back (HTTP 409) and is merged field by
 *   field. Non-overlapping edits merge and save automatically.
 * - Edits to the same field in two tabs set `status === "conflict"` and expose
 *   `conflict.fields`. Call `resolveConflict("local" | "remote" | { field: ... })`
 *   to pick a side; until then nothing is overwritten on the server.
 * - Saves are announced on a BroadcastChannel. An idle tab adopts newer work
 *   immediately; a tab with unsaved edits merges them onto it.
 * - On reopen, unsaved edits left by a closed or crashed tab are merged onto
 *   any newer server copy instead of overwriting it.
 */

function createTabId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function useDraftAutosave({
  draftId,
  value,
  onRestore,
  debounceMs = 1500,
  endpoint,
}) {
  const [status, setStatus] = useState("idle");
  const [lastSavedAt, setLastSavedAt] = useState(null);
  const [error, setError] = useState(null);
  const [hasDraft, setHasDraft] = useState(false);
  const [conflict, setConflict] = useState(null);

  const serialized = JSON.stringify(value ?? {});
  const timerRef = useRef(null);
  const mountedRef = useRef(true);
  const restoredRef = useRef(false);
  // Value currently being written, so re-renders it causes do not queue a duplicate save.
  const inFlightValueRef = useRef(null);
  const tabIdRef = useRef(null);
  if (!tabIdRef.current) tabIdRef.current = createTabId();
  // Last revision this tab knows the saved draft is at, and the value saved at it.
  const revisionRef = useRef(0);
  const baseValueRef = useRef(null);
  const conflictRef = useRef(null);
  const channelRef = useRef(null);
  const onRestoreRef = useRef(onRestore);
  onRestoreRef.current = onRestore;
  const serializedRef = useRef(serialized);
  serializedRef.current = serialized;

  const storage = () => {
    try {
      return typeof window !== "undefined" ? window.localStorage : null;
    } catch {
      return null;
    }
  };

  const applyValue = useCallback((next) => {
    if (typeof onRestoreRef.current !== "function") return false;
    try {
      onRestoreRef.current(next);
      return true;
    } catch {
      // Restoring into component state failed; keep the current state.
      return false;
    }
  }, []);

  // `base` is the value both sides started from; it is kept so the conflict
  // can be re-merged against edits made while it is open.
  const enterConflict = useCallback((merge, remoteValue, remoteRevision, base) => {
    const next = {
      fields: merge.conflicts.map((entry) => entry.field),
      base,
      remoteValue,
      remoteRevision,
    };
    conflictRef.current = next;
    setConflict(next);
    if (mountedRef.current) setStatus("conflict");
  }, []);

  // Persist `nextValue` based on `revisionRef`. Returns true when saved.
  const persist = useCallback(
    async (nextValue, { allowAutoMerge = true, recreated = false } = {}) => {
      inFlightValueRef.current = nextValue;
      const local = storage();
      const savedAt = new Date().toISOString();
      // Keep the unsaved edits and their base locally first: if the tab dies
      // mid-request they are recovered (and merged) on next open.
      writeDraftSnapshot(local, draftId, {
        value: nextValue,
        baseValue: baseValueRef.current,
        revision: revisionRef.current,
        savedAt,
        tabId: tabIdRef.current,
      });

      let revision = revisionRef.current + 1;
      if (endpoint) {
        const res = await fetch(endpoint, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            draftId,
            value: nextValue,
            baseRevision: revisionRef.current,
            tabId: tabIdRef.current,
          }),
        });
        if (res.status === 409) {
          const data = await res.json().catch(() => ({}));
          const current = data?.current;
          if (!current) {
            if (recreated) throw new Error("Save failed with status 409");
            // The draft was discarded elsewhere (e.g. published from another tab):
            // start a fresh draft from this tab's value, once.
            revisionRef.current = 0;
            baseValueRef.current = null;
            return persist(nextValue, { allowAutoMerge, recreated: true });
          }
          const base = baseValueRef.current;
          const merge = mergeDraftValues({ base, local: nextValue, remote: current.value });
          revisionRef.current = current.revision;
          baseValueRef.current = current.value;
          if (merge.status === MERGE_STATUS.UNCHANGED) {
            // The other tab already saved exactly this value.
            writeDraftSnapshot(local, draftId, {
              value: current.value,
              baseValue: current.value,
              revision: current.revision,
              savedAt,
              tabId: tabIdRef.current,
            });
            return true;
          }
          if (merge.status === MERGE_STATUS.CONFLICT || !allowAutoMerge) {
            enterConflict(merge, current.value, current.revision, base);
            return false;
          }
          if (!draftValuesEqual(merge.value, nextValue)) {
            applyValue(merge.value);
          }
          // Retry once on top of the newer revision; a second race becomes a conflict.
          return persist(merge.value, { allowAutoMerge: false });
        }
        if (!res.ok) {
          throw new Error(`Save failed with status ${res.status}`);
        }
        const data = await res.json().catch(() => ({}));
        if (Number.isInteger(data?.revision)) revision = data.revision;
      } else {
        // localStorage-only mode: another tab may have written a newer snapshot.
        const stored = readDraftSnapshot(local, draftId);
        if (stored && stored.tabId && stored.tabId !== tabIdRef.current && stored.revision > revisionRef.current) {
          const base = baseValueRef.current;
          const merge = mergeDraftValues({ base, local: nextValue, remote: stored.value });
          revisionRef.current = stored.revision;
          baseValueRef.current = stored.value;
          if (merge.status === MERGE_STATUS.CONFLICT) {
            enterConflict(merge, stored.value, stored.revision, base);
            return false;
          }
          if (!draftValuesEqual(merge.value, nextValue)) {
            applyValue(merge.value);
          }
          return persist(merge.value, { allowAutoMerge: false });
        }
        revision = Math.max(revisionRef.current, stored?.revision ?? 0) + 1;
      }

      revisionRef.current = revision;
      baseValueRef.current = nextValue;
      writeDraftSnapshot(local, draftId, {
        value: nextValue,
        baseValue: nextValue,
        revision,
        savedAt,
        tabId: tabIdRef.current,
      });
      try {
        channelRef.current?.postMessage(
          draftSavedMessage({ draftId, tabId: tabIdRef.current, revision, value: nextValue, savedAt }),
        );
      } catch {
        // Cross-tab notification is best-effort; revisions still catch races.
      }
      return true;
    },
    [draftId, endpoint, applyValue, enterConflict],
  );

  const runSave = useCallback(
    async (nextValue, options) => {
      inFlightValueRef.current = nextValue;
      try {
        const saved = await persist(nextValue, options);
        if (saved) {
          setError(null);
          setHasDraft(true);
          setLastSavedAt(new Date());
          if (mountedRef.current) setStatus("saved");
        }
        return saved;
      } catch (err) {
        setError(err?.message || "Failed to save draft");
        if (mountedRef.current) setStatus("error");
        return false;
      } finally {
        inFlightValueRef.current = null;
      }
    },
    [persist],
  );

  const scheduleSave = useCallback(
    (nextValue) => {
      setStatus("saving");
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        runSave(nextValue);
      }, debounceMs);
    },
    [runSave, debounceMs],
  );

  // Restore once on mount: merge local unsaved edits with the server copy.
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    conflictRef.current = null;
    setConflict(null);

    async function restore() {
      const snapshot = readDraftSnapshot(storage(), draftId);
      let server = null;

      if (endpoint) {
        try {
          const res = await fetch(`${endpoint}?draftId=${encodeURIComponent(draftId)}`, {
            method: "GET",
            headers: { "Content-Type": "application/json" },
          });
          if (res.ok) {
            const data = await res.json();
            if (data?.draft?.value) {
              server = {
                value: data.draft.value,
                revision: Number.isInteger(data.draft.revision) ? data.draft.revision : 0,
              };
            }
          }
        } catch {
          // Server restore is best-effort.
        }
      }

      if (cancelled) return;
      const plan = planDraftRestore({ snapshot, server });
      revisionRef.current = plan.revision;
      baseValueRef.current = plan.baseValue;

      if (plan.value && applyValue(plan.value)) setHasDraft(true);
      restoredRef.current = true;
      if (plan.conflict) {
        enterConflict(plan.conflict, plan.conflict.remote, plan.revision, snapshot?.baseValue ?? null);
      } else if (plan.pendingSave && plan.value) {
        // Recovered or merged edits still have to reach the server.
        scheduleSave(plan.value);
      } else if (mountedRef.current) {
        setStatus("idle");
      }
    }

    restore();
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId]);

  // Cross-tab coordination: adopt or merge saves announced by other tabs.
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return undefined;
    let channel;
    try {
      channel = new BroadcastChannel(DRAFT_CHANNEL_NAME);
    } catch {
      return undefined;
    }
    channelRef.current = channel;
    channel.onmessage = (event) => {
      const message = event?.data;
      if (!isNewerRemoteSave(message, { draftId, tabId: tabIdRef.current, revision: revisionRef.current })) return;
      if (conflictRef.current) {
        // Already waiting on the user: refresh the remote side of the conflict.
        const base = conflictRef.current.base;
        const merge = mergeDraftValues({ base, local: JSON.parse(serializedRef.current), remote: message.value });
        revisionRef.current = message.revision;
        baseValueRef.current = message.value;
        if (merge.status === MERGE_STATUS.CONFLICT) {
          enterConflict(merge, message.value, message.revision, base);
          return;
        }
        conflictRef.current = null;
        setConflict(null);
        applyValue(merge.value);
        runSave(merge.value);
        return;
      }

      const current = JSON.parse(serializedRef.current);
      const base = baseValueRef.current;
      const unsaved = !draftValuesEqual(current, base);
      const merge = unsaved
        ? mergeDraftValues({ base, local: current, remote: message.value })
        : { status: MERGE_STATUS.MERGED, value: message.value, conflicts: [] };
      revisionRef.current = message.revision;
      baseValueRef.current = message.value;
      if (merge.status === MERGE_STATUS.CONFLICT) {
        if (timerRef.current) clearTimeout(timerRef.current);
        enterConflict(merge, message.value, message.revision, base);
        return;
      }
      if (!draftValuesEqual(merge.value, current)) {
        applyValue(merge.value);
      }
      setHasDraft(true);
    };
    return () => {
      channelRef.current = null;
      try {
        channel.close();
      } catch {
        // ignore
      }
    };
  }, [draftId, applyValue, enterConflict, runSave]);

  // Debounced autosave on every change after the initial restore. Values
  // already saved (or being saved) are skipped, so applying a restored or
  // adopted draft does not echo a save back.
  useEffect(() => {
    if (!restoredRef.current) return;
    const current = JSON.parse(serialized);
    // While a conflict is open, keep edits local and do not overwrite the server.
    if (conflictRef.current) {
      writeDraftSnapshot(storage(), draftId, {
        value: current,
        baseValue: baseValueRef.current,
        revision: revisionRef.current,
        tabId: tabIdRef.current,
      });
      return;
    }
    if (draftValuesEqual(current, baseValueRef.current) || draftValuesEqual(current, inFlightValueRef.current)) return;
    scheduleSave(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serialized, draftId]);

  // Clear a pending debounce when the hook unmounts or the draft changes.
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, [draftId]);

  /**
   * Resolve an open conflict. `resolution` is "local" (keep this tab's edits),
   * "remote" (take the other tab's version) or a per-field map of either.
   */
  const resolveConflict = useCallback(
    async (resolution = "local") => {
      const open = conflictRef.current;
      if (!open) return false;
      const current = JSON.parse(serializedRef.current);
      // Re-merge against the latest local edits made while the conflict was open.
      const merge = mergeDraftValues({ base: open.base, local: current, remote: open.remoteValue });
      const resolved = resolveDraftConflict(merge, resolution);
      conflictRef.current = null;
      setConflict(null);
      if (!draftValuesEqual(resolved, current)) {
        applyValue(resolved);
      }
      setStatus("saving");
      return runSave(resolved, { allowAutoMerge: true });
    },
    [applyValue, runSave],
  );

  const clear = useCallback(() => {
    try {
      window.localStorage.removeItem(`eduvault:draft:${draftId}`);
    } catch {
      // ignore
    }
    conflictRef.current = null;
    setConflict(null);
    revisionRef.current = 0;
    baseValueRef.current = null;
    setHasDraft(false);
    setLastSavedAt(null);
    setStatus("idle");
  }, [draftId]);

  return { status, lastSavedAt, error, hasDraft, clear, conflict, resolveConflict };
}
