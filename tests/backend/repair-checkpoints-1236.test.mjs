/**
 * Resumable repair tooling with checkpoints — Issue #1236
 *
 * Verifies:
 * - Bounded-memory streaming planHash matches in-memory hash byte-for-byte
 * - Resumable bounded-batch rollback with per-item checkpoints and transient retries
 * - Checkpoint lease / fencing guard (concurrent worker rejection + expiry takeover)
 * - Authorized pause / resume workflow across planning and apply phases
 * - Pre-resume checkpoint tamper verification (verifyPlanCheckpoints)
 * - CLI plan extensions (--max-items, --verify-plan, --pause-plan, --resume)
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  REPAIR_ITEM_STATUS,
  REPAIR_PLAN_ITEMS_COLLECTION,
  REPAIR_PLAN_STATUS,
  REPAIR_PLANS_COLLECTION,
  RepairPlanError,
  __testing,
  applyRepairPlan,
  pauseRepairPlan,
  planRepair,
  rollbackRepairPlan,
  verifyPlanCheckpoints,
} from "../../src/lib/maintenance/repairPlan.js";
import { detectMaterialRepair } from "../../src/lib/maintenance/materialRepairRules.js";
import { runPlanCommand } from "../../scripts/repair-materials.mjs";
import { createMemoryMongo } from "./helpers/memoryMongo.mjs";

const admin = { id: "op-admin", role: "admin" };
const creator = { id: "creator-1", role: "creator" };

function seedMaterials(count = 6) {
  const docs = [];
  for (let i = 1; i <= count; i += 1) {
    docs.push({
      _id: `m${String(i).padStart(2, "0")}`,
      title: `Material ${i}`,
      fileUrl: `ipfs://cid-${i}`,
      visibility: "public",
      price: i,
    });
  }
  return createMemoryMongo({ materials: docs });
}

const base = {
  collectionName: "materials",
  detect: detectMaterialRepair,
  ruleVersion: "materials-v1",
  audit: false,
};

describe("#1236 — streaming planHash & checkpoint verification", () => {
  test("streaming O(B)-memory planHash matches in-memory computePlanHash byte-for-byte", async () => {
    const db = seedMaterials(12);
    const report = await planRepair({ db, planId: "stream-hash", actor: admin, batchSize: 3, ...base });

    const allItems = await db.collection(REPAIR_PLAN_ITEMS_COLLECTION).find({ planId: "stream-hash" }).toArray();
    const expected = __testing.computePlanHash(allItems);
    assert.equal(report.planHash, expected);

    const verified = await verifyPlanCheckpoints({ db, planId: "stream-hash", expectedPlanHash: expected, batchSize: 2 });
    assert.equal(verified.valid, true);
    assert.equal(verified.itemCount, 12);
    assert.equal(verified.computedPlanHash, expected);
  });

  test("verifyPlanCheckpoints detects tampered plan item before resume", async () => {
    const db = seedMaterials(4);
    const report = await planRepair({ db, planId: "tamper-1", actor: admin, ...base });

    // Tamper with one item's proposed after-value.
    const item = db.get(REPAIR_PLAN_ITEMS_COLLECTION, 'tamper-1:"m01"');
    item.changes[0].after = "ipfs://malicious-overwrite";
    db.put(REPAIR_PLAN_ITEMS_COLLECTION, item);

    const check = await verifyPlanCheckpoints({ db, planId: "tamper-1", expectedPlanHash: report.planHash, batchSize: 2 });
    assert.equal(check.valid, false);
    assert.match(check.reason, /does not match stored planHash/i);
  });
});

describe("#1236 — resumable bounded-batch rollback with retry", () => {
  test("rolls back in bounded maxItems slices and resumes to completion", async () => {
    const original = seedMaterials(5).all("materials");
    const db = seedMaterials(5);
    const plan = await planRepair({ db, planId: "rb-batch", actor: admin, ...base });
    await applyRepairPlan({ db, planId: "rb-batch", expectedPlanHash: plan.planHash, actor: admin, audit: false });

    const first = await rollbackRepairPlan({ db, planId: "rb-batch", actor: admin, reason: "staged revert", maxItems: 2, audit: false });
    assert.equal(first.status, REPAIR_PLAN_STATUS.ROLLING_BACK);
    assert.equal(first.run.restored, 2);
    assert.equal(first.retryable, 3);

    const second = await rollbackRepairPlan({ db, planId: "rb-batch", actor: admin, reason: "staged revert", maxItems: 2, audit: false });
    assert.equal(second.status, REPAIR_PLAN_STATUS.ROLLING_BACK);
    assert.equal(second.run.restored, 2);
    assert.equal(second.retryable, 1);

    const final = await rollbackRepairPlan({ db, planId: "rb-batch", actor: admin, reason: "staged revert", maxItems: 2, audit: false });
    assert.equal(final.status, REPAIR_PLAN_STATUS.ROLLED_BACK);
    assert.equal(final.run.restored, 1);
    assert.equal(final.retryable, 0);
    assert.deepEqual(db.all("materials"), original);
  });

  test("retries transient write failure during rollback and exhausts after maxAttempts", async () => {
    const db = seedMaterials(3);
    const plan = await planRepair({ db, planId: "rb-retry", actor: admin, ...base });
    await applyRepairPlan({ db, planId: "rb-retry", expectedPlanHash: plan.planHash, actor: admin, audit: false });

    db.failNext("materials", "updateOne", 1);
    const first = await rollbackRepairPlan({ db, planId: "rb-retry", actor: admin, reason: "transient fail", maxAttempts: 2, audit: false });
    assert.equal(first.status, REPAIR_PLAN_STATUS.ROLLING_BACK);
    assert.equal(first.run.failed, 1);
    assert.equal(first.run.restored, 2);
    assert.equal(first.retryable, 1);

    const retry = await rollbackRepairPlan({ db, planId: "rb-retry", actor: admin, reason: "transient fail", maxAttempts: 2, audit: false });
    assert.equal(retry.status, REPAIR_PLAN_STATUS.ROLLED_BACK);
    assert.equal(retry.run.restored, 1);
    assert.equal(retry.retryable, 0);

    // Exhausted retries end in ROLLED_BACK_WITH_CONFLICTS
    const db2 = seedMaterials(2);
    const plan2 = await planRepair({ db: db2, planId: "rb-exhaust", actor: admin, ...base });
    await applyRepairPlan({ db: db2, planId: "rb-exhaust", expectedPlanHash: plan2.planHash, actor: admin, audit: false });

    db2.failNext("materials", "updateOne", 2);
    await rollbackRepairPlan({ db: db2, planId: "rb-exhaust", actor: admin, reason: "outage", maxItems: 1, maxAttempts: 2, audit: false });
    const done = await rollbackRepairPlan({ db: db2, planId: "rb-exhaust", actor: admin, reason: "outage", maxAttempts: 2, audit: false });
    assert.equal(done.status, REPAIR_PLAN_STATUS.ROLLED_BACK_WITH_CONFLICTS);
    assert.equal(done.counts[REPAIR_ITEM_STATUS.ROLLBACK_FAILED], 1);
  });
});

describe("#1236 — checkpoint lease fencing and pause/resume", () => {
  test("blocks concurrent worker while lease is active and allows takeover after expiry", async () => {
    let clock = new Date("2026-12-01T10:00:00.000Z").getTime();
    const now = () => new Date(clock);
    const db = seedMaterials(4);
    const plan = await planRepair({ db, planId: "lease-1", actor: admin, now, ...base });

    // Simulate an active lease held by worker-a for 60s.
    const stored = db.get(REPAIR_PLANS_COLLECTION, "lease-1");
    stored.lease = { owner: "worker-a", acquiredAt: now(), expiresAt: new Date(clock + 60_000) };
    db.put(REPAIR_PLANS_COLLECTION, stored);

    await assert.rejects(
      () => applyRepairPlan({ db, planId: "lease-1", expectedPlanHash: plan.planHash, actor: admin, workerId: "worker-b", leaseMs: 60_000, now, audit: false }),
      (e) => e instanceof RepairPlanError && e.code === "REPAIR_PLAN_LOCKED" && e.status === 409
    );

    // Advance past expiry: worker-b safely takes over and finishes.
    clock += 61_000;
    const applied = await applyRepairPlan({ db, planId: "lease-1", expectedPlanHash: plan.planHash, actor: admin, workerId: "worker-b", leaseMs: 60_000, now, audit: false });
    assert.equal(applied.status, REPAIR_PLAN_STATUS.APPLIED);
    assert.equal(db.get(REPAIR_PLANS_COLLECTION, "lease-1").lease, null);
  });

  test("pauseRepairPlan enforces authorization, blocks un-resumed applies, and resumes cleanly", async () => {
    const db = seedMaterials(4);
    const plan = await planRepair({ db, planId: "pause-1", actor: admin, ...base });
    await applyRepairPlan({ db, planId: "pause-1", expectedPlanHash: plan.planHash, actor: admin, maxItems: 2, audit: false });

    // Unauthorized actor cannot pause.
    await assert.rejects(
      () => pauseRepairPlan({ db, planId: "pause-1", actor: creator, reason: "halt", audit: false }),
      (e) => e instanceof RepairPlanError && e.status === 403
    );

    const paused = await pauseRepairPlan({ db, planId: "pause-1", actor: admin, reason: "investigate latency", audit: false });
    assert.equal(paused.status, REPAIR_PLAN_STATUS.PAUSED);

    // Apply without resume: true is refused.
    await assert.rejects(
      () => applyRepairPlan({ db, planId: "pause-1", expectedPlanHash: plan.planHash, actor: admin, audit: false }),
      (e) => e instanceof RepairPlanError && e.code === "REPAIR_PLAN_PAUSED" && e.status === 409
    );

    // Rollback without resume: true is also refused while paused.
    await assert.rejects(
      () => rollbackRepairPlan({ db, planId: "pause-1", actor: admin, reason: "halt", audit: false }),
      (e) => e instanceof RepairPlanError && e.code === "REPAIR_PLAN_PAUSED" && e.status === 409
    );

    // Authorized resume finishes remaining items.
    const resumed = await applyRepairPlan({ db, planId: "pause-1", expectedPlanHash: plan.planHash, actor: admin, resume: true, audit: false });
    assert.equal(resumed.status, REPAIR_PLAN_STATUS.APPLIED);
    assert.equal(resumed.counts[REPAIR_ITEM_STATUS.APPLIED], 4);
  });

  test("CLI runPlanCommand supports --max-items, --verify-plan, --pause-plan, and --resume", async () => {
    const db = seedMaterials(4);
    const argv = (...args) => ["node", "scripts/repair-materials.mjs", ...args];

    const planned = await runPlanCommand({ db, argv: argv("--plan", "cli-1236", "--batch-size", "2"), operator: "ops-1" });
    const verified = await runPlanCommand({ db, argv: argv("--verify-plan", "cli-1236", "--plan-hash", planned.planHash), operator: "ops-1" });
    assert.equal(verified.valid, true);

    const slice = await runPlanCommand({ db, argv: argv("--apply-plan", "cli-1236", "--plan-hash", planned.planHash, "--max-items", "2"), operator: "ops-1" });
    assert.equal(slice.status, REPAIR_PLAN_STATUS.APPLYING);

    const paused = await runPlanCommand({ db, argv: argv("--pause-plan", "cli-1236", "--reason", "check metrics"), operator: "ops-1" });
    assert.equal(paused.status, REPAIR_PLAN_STATUS.PAUSED);

    const done = await runPlanCommand({ db, argv: argv("--apply-plan", "cli-1236", "--plan-hash", planned.planHash, "--resume"), operator: "ops-1" });
    assert.equal(done.status, REPAIR_PLAN_STATUS.APPLIED);
  });
});
