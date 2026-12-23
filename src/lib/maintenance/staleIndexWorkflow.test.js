import { describe, expect, it } from "vitest";
import {
  STALE_INDEX_REASONS,
  STALE_REPAIR_ACTIONS,
  defaultComputeChecksum,
  detectStaleIndexEntries,
  rollbackStaleIndexRepair,
  runStaleIndexRepairWorkflow,
} from "./staleIndexWorkflow.js";

const NOW = new Date("2026-12-19T12:00:00.000Z");

function buildFixtures() {
  const healthy = {
    id: "m-healthy",
    title: "Healthy Course",
    visibility: "public",
    version: 3,
  };
  const versionLag = {
    id: "m-lag",
    title: "Updated Course",
    visibility: "public",
    version: 5,
  };
  const checksumDrift = {
    id: "m-checksum",
    title: "Edited Title",
    visibility: "public",
    version: 2,
  };
  const expiredTtl = {
    id: "m-ttl",
    title: "Old Index Entry",
    visibility: "public",
    version: 1,
  };
  const archivedNow = {
    id: "m-archived",
    title: "Archived Course",
    visibility: "public",
    archived: true,
    version: 1,
  };
  const missingFromIndex = {
    id: "m-missing",
    title: "Brand New Course",
    visibility: "public",
    version: 1,
  };

  const sourceRecords = [
    healthy,
    versionLag,
    checksumDrift,
    expiredTtl,
    archivedNow,
    missingFromIndex,
  ];

  const indexEntries = [
    {
      id: "m-healthy",
      version: 3,
      checksum: defaultComputeChecksum(healthy),
      indexedAt: "2026-12-19T11:45:00.000Z",
    },
    {
      id: "m-lag",
      version: 4,
      checksum: defaultComputeChecksum(versionLag),
      indexedAt: "2026-12-19T11:45:00.000Z",
    },
    {
      id: "m-checksum",
      version: 2,
      checksum: "stale-checksum-hash",
      indexedAt: "2026-12-19T11:45:00.000Z",
    },
    {
      id: "m-ttl",
      version: 1,
      checksum: defaultComputeChecksum(expiredTtl),
      indexedAt: "2026-12-19T08:00:00.000Z",
    },
    {
      id: "m-archived",
      version: 1,
      checksum: defaultComputeChecksum(archivedNow),
      indexedAt: "2026-12-19T11:45:00.000Z",
    },
    {
      id: "m-orphan",
      version: 1,
      checksum: "orphan-hash",
      indexedAt: "2026-12-19T11:45:00.000Z",
    },
  ];

  return { sourceRecords, indexEntries };
}

describe("stale-index detection and repair workflow (#1279)", () => {
  it("detects all six staleness categories and leaves healthy entries untouched", () => {
    const { sourceRecords, indexEntries } = buildFixtures();
    const detection = detectStaleIndexEntries({
      sourceRecords,
      indexEntries,
      now: NOW,
      maxStaleAgeMs: 3_600_000,
    });

    const reasonById = Object.fromEntries(
      detection.findings.map((finding) => [finding.id, finding.reason])
    );

    expect(detection.summary.staleCount).toBe(6);
    expect(reasonById).toEqual({
      "m-lag": STALE_INDEX_REASONS.VERSION_LAG,
      "m-checksum": STALE_INDEX_REASONS.CHECKSUM_MISMATCH,
      "m-ttl": STALE_INDEX_REASONS.TTL_EXPIRED,
      "m-archived": STALE_INDEX_REASONS.VISIBILITY_DRIFT,
      "m-orphan": STALE_INDEX_REASONS.ORPHANED_ENTRY,
      "m-missing": STALE_INDEX_REASONS.MISSING_ENTRY,
    });
    expect(reasonById["m-healthy"]).toBeUndefined();
  });

  it("supports dry-run preview, retries transient failures, and converges index state on apply", async () => {
    const { sourceRecords, indexEntries } = buildFixtures();
    const indexMap = new Map(indexEntries.map((entry) => [entry.id, entry]));

    const dryRunReport = await runStaleIndexRepairWorkflow({
      actor: { id: "auditor-1", role: "auditor" },
      sourceRecords,
      indexEntries: [...indexMap.values()],
      dryRun: true,
      now: NOW,
    });

    expect(dryRunReport.dryRun).toBe(true);
    expect(dryRunReport.planned).toHaveLength(6);
    expect(dryRunReport.applied).toEqual([]);
    expect(indexMap.has("m-orphan")).toBe(true);

    let lagAttempts = 0;
    const applyReport = await runStaleIndexRepairWorkflow({
      actor: { id: "admin-1", role: "admin" },
      sourceRecords,
      indexEntries: [...indexMap.values()],
      dryRun: false,
      now: NOW,
      maxRetries: 3,
      applyRepair: async (finding) => {
        if (finding.id === "m-lag" && lagAttempts === 0) {
          lagAttempts += 1;
          const err = new Error("transient index write timeout");
          err.retryable = true;
          throw err;
        }
        if (
          finding.action === STALE_REPAIR_ACTIONS.REMOVE_ORPHAN ||
          finding.action === STALE_REPAIR_ACTIONS.REMOVE_RESTRICTED
        ) {
          indexMap.delete(finding.id);
          return;
        }
        indexMap.set(finding.id, {
          id: finding.source.id,
          version: finding.source.version,
          checksum: defaultComputeChecksum(finding.source),
          indexedAt: NOW.toISOString(),
        });
      },
    });

    expect(applyReport.applied).toHaveLength(6);
    expect(applyReport.failed).toEqual([]);
    expect(applyReport.retried).toEqual([{ id: "m-lag", attempts: 2 }]);

    // Re-running detection after repair must report zero stale entries.
    const verifyClean = detectStaleIndexEntries({
      sourceRecords,
      indexEntries: [...indexMap.values()],
      now: NOW,
    });
    expect(verifyClean.summary.staleCount).toBe(0);
  });

  it("enforces role authorization and bounded maxItems caps", async () => {
    const { sourceRecords, indexEntries } = buildFixtures();

    await expect(
      runStaleIndexRepairWorkflow({
        actor: null,
        sourceRecords,
        indexEntries,
        dryRun: true,
      })
    ).rejects.toThrow(/Authentication is required/);

    await expect(
      runStaleIndexRepairWorkflow({
        actor: { id: "auditor-1", role: "auditor" },
        sourceRecords,
        indexEntries,
        dryRun: false,
        applyRepair: async () => {},
      })
    ).rejects.toThrow(/not authorized/);

    const bounded = await runStaleIndexRepairWorkflow({
      actor: { id: "admin-1", role: "admin" },
      sourceRecords,
      indexEntries,
      dryRun: true,
      maxItems: 2,
      now: NOW,
    });
    expect(bounded.planned).toHaveLength(2);
    expect(bounded.truncated).toBe(true);
  });

  it("rolls back mutated index entries to pre-run snapshots when rollbackOnFailure triggers", async () => {
    const { sourceRecords, indexEntries } = buildFixtures();
    const indexMap = new Map(indexEntries.map((entry) => [entry.id, { ...entry }]));
    const originalOrphan = { ...indexMap.get("m-orphan") };

    const report = await runStaleIndexRepairWorkflow({
      actor: { id: "maintainer-1", role: "maintainer" },
      sourceRecords,
      indexEntries: [...indexMap.values()],
      dryRun: false,
      now: NOW,
      rollbackOnFailure: true,
      maxRetries: 2,
      applyRepair: async (finding) => {
        if (finding.id === "m-missing") {
          throw new Error("index cluster read-only");
        }
        if (
          finding.action === STALE_REPAIR_ACTIONS.REMOVE_ORPHAN ||
          finding.action === STALE_REPAIR_ACTIONS.REMOVE_RESTRICTED
        ) {
          indexMap.delete(finding.id);
        } else {
          indexMap.set(finding.id, {
            id: finding.source.id,
            version: finding.source.version,
            checksum: defaultComputeChecksum(finding.source),
            indexedAt: NOW.toISOString(),
          });
        }
      },
      restoreSnapshot: async (snap) => {
        if (snap.previousEntry === null) {
          indexMap.delete(snap.id);
        } else {
          indexMap.set(snap.id, snap.previousEntry);
        }
      },
    });

    expect(report.rolledBack).toBe(true);
    expect(report.rolledBackCount).toBe(5);
    expect(report.failed).toHaveLength(1);
    expect(report.rollbackFailures).toEqual([]);
    expect(indexMap.get("m-orphan")).toEqual(originalOrphan);
    expect(indexMap.get("m-lag").version).toBe(4);

    // Verify unauthorized manual rollback is rejected.
    await expect(
      rollbackStaleIndexRepair({
        actor: { id: "operator-1", role: "operator" },
        snapshots: report.snapshots,
        restoreSnapshot: async () => {},
      })
    ).rejects.toThrow(/not authorized/);
  });
});
