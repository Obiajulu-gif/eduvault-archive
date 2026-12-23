import { NextResponse } from "next/server";
import { getDb } from "@/lib/mongodb";
import { requirePermission } from "@/lib/api/auth";
import {
  DRAFT_CONFLICT_CODE,
  draftValuesEqual,
  parseBaseRevision,
} from "@/lib/drafts/draftConflictRecovery";

export const dynamic = "force-dynamic";

const COLLECTION = "resource_drafts";

// Restore a saved draft for the authenticated creator.
export async function GET(request) {
  try {
    const authorization = await requirePermission(request, "creator:manage");
    if (!authorization.ok) {
      return NextResponse.json({ error: "Forbidden" }, { status: authorization.status });
    }
    const user = authorization.user;

    const { searchParams } = new URL(request.url);
    const draftId = searchParams.get("draftId");
    if (!draftId) {
      return NextResponse.json({ error: "Missing draftId" }, { status: 400 });
    }

    const db = await getDb();
    const draft = await db.collection(COLLECTION).findOne({
      userRef: user._id?.toString() || user.walletAddress,
      draftId,
    });

    if (!draft) {
      return NextResponse.json({ success: true, draft: null });
    }

    return NextResponse.json({
      success: true,
      draft: {
        draftId,
        value: draft.value,
        savedAt: draft.savedAt,
        // Drafts saved before #1275 have no revision; they are revision 0.
        revision: Number.isInteger(draft.revision) ? draft.revision : 0,
      },
    });
  } catch (error) {
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

// Persist a draft for the authenticated creator.
//
// Concurrency strategy:
// - The default Mongo upsert is not atomic across concurrent writes and can raise E11000 duplicate-key errors or create duplicate documents if a unique index is missing.
// - We enforce a unique compound index on (userRef, draftId) and retry on duplicate-key errors so the last writer wins with a single canonical record.
// - The write is idempotent: repeated PUTs with the same payload produce the same document state.
//
// Multi-tab conflict detection (#1275):
// - Every save increments `revision`. A client that sends `baseRevision` gets a
//   compare-and-swap write: if another tab saved since, the write is refused
//   with 409 DRAFT_REVISION_CONFLICT and the current copy so the client can
//   merge. A `baseRevision` of 0 means "no saved draft yet" and also matches
//   legacy drafts without a revision.
// - A retried PUT whose value already matches the stored draft (the first
//   attempt succeeded but its response was lost) is answered with 200, not 409.
// - Requests without `baseRevision` keep the original last-writer-wins
//   behaviour, so older clients continue to work unchanged.
const MAX_UPSERT_RETRIES = 5;
const MAX_TAB_ID_LENGTH = 64;

async function ensureDraftIndex(db) {
  try {
    await db.collection(COLLECTION).createIndex(
      { userRef: 1, draftId: 1 },
      { unique: true, name: "userRef_draftId_unique" }
    );
  } catch (error) {
    // Index already exists with the same spec, or a conflicting index exists.
    // Either way the invariant is enforced by the DB or the retry loop.
    if (error?.code !== 85 && error?.codeName !== "IndexOptionsConflict") {
      throw error;
    }
  }
}

export async function PUT(request) {
  try {
    const authorization = await requirePermission(request, "creator:manage");
    if (!authorization.ok) {
      return NextResponse.json({ error: "Forbidden" }, { status: authorization.status });
    }
    const user = authorization.user;

    const body = await request.json();
    const { draftId, value } = body;
    if (!draftId || typeof value !== "object" || value === null) {
      return NextResponse.json({ error: "Invalid draft payload" }, { status: 400 });
    }
    const baseRevision = parseBaseRevision(body.baseRevision);
    if (baseRevision === null) {
      return NextResponse.json({ error: "Invalid baseRevision" }, { status: 400 });
    }
    const tabId =
      typeof body.tabId === "string" && body.tabId.length <= MAX_TAB_ID_LENGTH ? body.tabId : null;

    const db = await getDb();
    await ensureDraftIndex(db);

    const userRef = user._id?.toString() || user.walletAddress;
    const now = new Date();

    if (baseRevision !== undefined) {
      return await saveWithRevisionCheck(db, { userRef, draftId, value, baseRevision, tabId, now });
    }

    let lastError = null;
    for (let attempt = 0; attempt < MAX_UPSERT_RETRIES; attempt++) {
      try {
        await db.collection(COLLECTION).updateOne(
          { userRef, draftId },
          {
            $set: {
              userRef,
              draftId,
              value,
              savedAt: now,
              updatedAt: now,
              lastTabId: tabId,
            },
            $inc: { revision: 1 },
            $setOnInsert: { createdAt: now },
          },
          { upsert: true }
        );

        const saved = await db.collection(COLLECTION).findOne({ userRef, draftId });
        return NextResponse.json({ success: true, savedAt: now, revision: saved?.revision ?? 1 });
      } catch (error) {
        // E11000: another concurrent upsert won the race. Retry as an
        // update against the now-existing document so the last writer wins.
        if (error?.code === 11000) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error("Failed to save draft after retries");
  } catch (error) {
    return NextResponse.json({ error: error.message || "Failed to save draft" }, { status: 500 });
  }
}

function conflictResponse(current) {
  return NextResponse.json(
    {
      error: "Draft was changed in another tab or session",
      code: DRAFT_CONFLICT_CODE,
      current: current
        ? {
            value: current.value,
            revision: Number.isInteger(current.revision) ? current.revision : 0,
            savedAt: current.savedAt,
          }
        : null,
    },
    { status: 409 }
  );
}

async function saveWithRevisionCheck(db, { userRef, draftId, value, baseRevision, tabId, now }) {
  const collection = db.collection(COLLECTION);
  const filter =
    baseRevision === 0
      ? { userRef, draftId, $or: [{ revision: { $exists: false } }, { revision: 0 }] }
      : { userRef, draftId, revision: baseRevision };
  try {
    const result = await collection.updateOne(
      filter,
      {
        $set: { userRef, draftId, value, savedAt: now, updatedAt: now, lastTabId: tabId },
        $inc: { revision: 1 },
        $setOnInsert: { createdAt: now },
      },
      // Only a "first save" may create the document; a later revision must exist.
      { upsert: baseRevision === 0 }
    );
    if (result.matchedCount > 0 || result.upsertedCount > 0) {
      return NextResponse.json({ success: true, savedAt: now, revision: baseRevision + 1 });
    }
  } catch (error) {
    // E11000: a draft already exists at a newer revision (the upsert tried to insert).
    if (error?.code !== 11000) throw error;
  }

  const current = await collection.findOne({ userRef, draftId });
  if (current && draftValuesEqual(current.value, value)) {
    // Retry of a save that already landed: report success instead of a conflict.
    return NextResponse.json({
      success: true,
      savedAt: current.savedAt,
      revision: Number.isInteger(current.revision) ? current.revision : 0,
    });
  }
  return conflictResponse(current);
}

// Discard a saved draft (e.g. after a successful publish).
export async function DELETE(request) {
  try {
    const authorization = await requirePermission(request, "creator:manage");
    if (!authorization.ok) {
      return NextResponse.json({ error: "Forbidden" }, { status: authorization.status });
    }
    const user = authorization.user;

    const { searchParams } = new URL(request.url);
    const draftId = searchParams.get("draftId");
    if (!draftId) {
      return NextResponse.json({ error: "Missing draftId" }, { status: 400 });
    }

    const db = await getDb();
    const userRef = user._id?.toString() || user.walletAddress;
    // deleteOne is idempotent: concurrent deletes of the same draft all
    // resolve to a single canonical result with no duplicate side-effects.
    await db.collection(COLLECTION).deleteOne({ userRef, draftId });

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
