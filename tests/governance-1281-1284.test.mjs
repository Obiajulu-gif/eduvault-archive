import assert from "node:assert/strict";
import test from "node:test";
import {
  RetentionHoldManager,
  checkPublicSchemaCompatibility,
  detectDuplicatesForReversibleMerge,
  runMaintenanceJob,
} from "../src/lib/governance/maintenanceAndHolds.mjs";

test("public schema compatibility checks required fields (#1282)", () => {
  assert.equal(checkPublicSchemaCompatibility({ id: "1", title: "Doc" }, ["id", "title"]).compatible, true);
  assert.deepEqual(checkPublicSchemaCompatibility({ id: "1" }, ["id", "title"]).missing, ["title"]);
});

test("retention hold lifecycle blocks deletion and records audit events (#1281)", () => {
  const mgr = new RetentionHoldManager();
  mgr.placeHold("rec-1", "admin", "audit", "2026-12-20T00:00:00Z");
  assert.equal(mgr.canDelete("rec-1"), false);
  mgr.releaseHold("rec-1", "admin", "2026-12-21T00:00:00Z");
  assert.equal(mgr.canDelete("rec-1"), true);
  assert.equal(mgr.auditEvents.length, 2);
});

test("duplicate detection yields reversible merge candidates (#1284)", () => {
  const dupes = detectDuplicatesForReversibleMerge(
    [
      { id: "a", checksum: "abc" },
      { id: "b", checksum: "abc" },
      { id: "c", checksum: "xyz" },
    ],
    (r) => r.checksum,
  );
  assert.equal(dupes.length, 1);
  assert.equal(dupes[0].primaryId, "a");
  assert.deepEqual(dupes[0].duplicateIds, ["b"]);
});

test("maintenance job supports dry-run without deleting records (#1283)", () => {
  const items = [{ id: "1", expired: true }, { id: "2", expired: false }];
  const dry = runMaintenanceJob({ items, shouldDelete: (x) => x.expired, dryRun: true });
  assert.equal(dry.wouldDeleteCount, 1);
  assert.deepEqual(dry.deletedIds, []);
  const live = runMaintenanceJob({ items, shouldDelete: (x) => x.expired, dryRun: false });
  assert.deepEqual(live.deletedIds, ["1"]);
});
