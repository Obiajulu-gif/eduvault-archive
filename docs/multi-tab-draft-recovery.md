# Conflict-aware multi-tab draft recovery (#1275)

The creator upload wizard autosaves its draft (#340) to localStorage and to
`/api/creator/materials/draft`. Both writes used to be last-writer-wins. With
the wizard open in two tabs, whichever tab saved last silently replaced the
other tab's edits. A tab that crashed with unsaved edits was later restored on
top of newer work saved from another tab.

Pieces:

- `src/lib/drafts/draftConflictRecovery.js`: pure merge, restore planning,
  snapshot and message helpers
- `src/app/api/creator/materials/draft/route.js`: revision compare-and-swap
- `src/hooks/useDraftAutosave.js`: wiring (fetch, localStorage,
  BroadcastChannel)
- `src/app/dashboard/upload/components/UploadWizard.jsx`: conflict prompt

## Server contract

| Request | Behaviour |
| --- | --- |
| `GET ?draftId=` | Adds `draft.revision`. Drafts saved before #1275 report `0`. |
| `PUT { draftId, value, baseRevision, tabId? }` | Compare-and-swap. Saves only if the stored revision equals `baseRevision`, then increments it and returns `{ revision }`. `baseRevision: 0` means "no saved draft yet" and also matches legacy drafts without a revision. |
| Stale `baseRevision` | `409 { code: "DRAFT_REVISION_CONFLICT", current: { value, revision, savedAt } }`. The stored draft is not modified. |
| Draft deleted in the meantime | `409` with `current: null`. |
| Retry of a save that already landed (same value, stale base) | `200` with the stored revision, not a false conflict. |
| `PUT` without `baseRevision` | Unchanged last-writer-wins behaviour for older clients. The revision is still incremented and returned. |
| Malformed `baseRevision` (negative, fractional, string) | `400`. |

Authorization is unchanged: `creator:manage` is required, and drafts and
revisions are scoped per creator (`userRef`), so the same `draftId` used by two
creators never conflicts.

## Client behaviour

1. **Every save states its base.** The hook sends the last revision it knows.
   The local snapshot (`eduvault:draft:<id>`) records the value, the base it
   was edited from, the revision and the tab id. It is written *before* the
   network call, so a crash mid-save is recoverable.
2. **409 → three-way merge.** The hook merges top-level fields of
   *base / this tab / server*:
   - a field changed on one side only is taken from that side;
   - a field changed the same way on both sides is not a conflict;
   - a field changed differently on both sides is a conflict.

   With no conflicts, the merged value is applied to the form and saved once
   more on top of the new revision. A second race in a row becomes a conflict
   instead of looping.
3. **Conflicts wait for the user.** `status` becomes `"conflict"` and
   `conflict.fields` lists the contested fields. Typing continues to be kept
   locally, but nothing is sent to the server until
   `resolveConflict("local" | "remote" | { field: "local" | "remote" })` is
   called. Resolution re-merges against the latest local edits, so typing done
   during the conflict is not lost.
4. **Cross-tab announcements.** After each save the tab posts
   `{ type: "draft-saved", draftId, tabId, revision, value }` on the
   `eduvault:draft-sync:v1` BroadcastChannel. A tab with no unsaved edits
   adopts the newer value immediately and does not save it back. A tab with
   unsaved edits merges them onto the new value, or enters a conflict if the
   same field was changed.
5. **Reopen and crash recovery.** On mount the hook compares the local
   snapshot with the server copy (`planDraftRestore`):
   - unsaved local edits on the current revision are resumed;
   - a clean local copy is replaced by newer server work;
   - unsaved edits based on an older revision are merged onto the newer
     server copy and saved, or shown as a conflict.

## Edge cases

- **Legacy snapshots** (written before #1275, with no base or revision) are
  treated as unsaved edits against an unknown base. When the server copy is
  not newer, the local copy wins, as it did before. When it is newer, every
  differing field is a conflict, so nothing is silently dropped.
- **Draft discarded in another tab** (for example after publishing): the next
  save recreates the draft from this tab's value once. If that also fails, it
  surfaces as a save error.
- **BroadcastChannel unavailable** (old browsers, some private modes): the
  revision check on the server still catches every race. Tabs only find out
  when they next save.
- **localStorage unavailable or full**: snapshot writes fail quietly, the
  server copy stays authoritative, and only crash recovery is lost.
- **No `endpoint`** (localStorage-only use of the hook): the snapshot itself
  carries the revision and tab id, so two tabs still detect and merge each
  other's writes.
- **Merge granularity** is top-level fields. Two tabs editing different parts
  of the same long description is a conflict on `description`, never a silent
  text merge.

## Rollback

- The server change is additive. Documents gain `revision` and `lastTabId`.
  Clients that do not send `baseRevision` behave exactly as before, and
  reverting the route leaves extra fields that nothing else reads.
- Reverting the hook restores last-writer-wins. The new snapshot format is a
  superset of the old one (`value`, `savedAt`), so the old hook still reads it.

## Tests

- `tests/backend/draft-conflict-recovery.test.mjs`: merge, resolution, restore
  planning, snapshots (legacy, corrupt, quota) and message filtering.
- `src/app/api/__tests__/draftRevision.route.test.js`: compare-and-swap,
  legacy writes, conflicts, deleted drafts, retry idempotency, validation, DB
  errors, authorization and per-creator scoping.
- `src/hooks/__tests__/useDraftAutosave.test.jsx`: base revision, auto-merge
  after 409, conflict and resolution both ways, crashed-tab recovery, server
  errors, an idle tab adopting a newer save, and a busy tab entering conflict.
