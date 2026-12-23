import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DOWNLOAD_AUDIT_RECEIPT_VERSION,
  createDownloadAuditReceiptStore,
  issueDownloadAuditReceipt,
  loadDownloadReceiptKeyring,
  verifyDownloadAuditReceipt,
} from "./downloadAuditReceipt.js";

const KEY_V1 = crypto.randomBytes(32).toString("base64");
const KEY_V2 = crypto.randomBytes(32).toString("base64");

function makeKeyring(overrides = {}) {
  return loadDownloadReceiptKeyring({
    DOWNLOAD_RECEIPT_KEYS: `v1:${KEY_V1},v2:${KEY_V2}`,
    DOWNLOAD_RECEIPT_ACTIVE_KEY_ID: "v1",
    DOWNLOAD_RECEIPT_REVOKED_KEY_IDS: "",
    ...overrides,
  });
}

const SAMPLE_EVENT = {
  downloadId: "dl-2026-001",
  courseId: "course-rust-101",
  buyerAddress: "GABC123456789BUYER",
  creatorAddress: "GXYZ987654321CREATOR",
  entitlementId: "ent-001",
  capabilityId: "cap-001",
  outcome: "granted",
  decisionSource: "onchain_entitlement",
  contentHash: "sha256:abcdef123456",
  bytesServed: 2048,
  byteRangeStart: 0,
  byteRangeEnd: 2047,
  // Sensitive fields that must never leak into the signed receipt.
  capabilityToken: "raw-secret-token-must-not-appear",
  signedUrl: "https://gateway.example/ipfs/bafy?token=secret",
};

describe("signed course-download audit receipts (#1202)", () => {
  it("issues and verifies a signed receipt without leaking raw tokens or URLs", () => {
    const keyring = makeKeyring();
    const receipt = issueDownloadAuditReceipt({
      downloadEvent: SAMPLE_EVENT,
      requester: { walletAddress: SAMPLE_EVENT.buyerAddress, role: "learner" },
      keyring,
      now: new Date("2026-12-19T08:00:00.000Z"),
    });

    expect(receipt.version).toBe(DOWNLOAD_AUDIT_RECEIPT_VERSION);
    expect(receipt.keyId).toBe("v1");
    expect(receipt.downloadId).toBe("dl-2026-001");
    expect(receipt.courseId).toBe("course-rust-101");
    expect(receipt.capabilityToken).toBeUndefined();
    expect(receipt.signedUrl).toBeUndefined();
    expect(JSON.stringify(receipt)).not.toContain("raw-secret-token");
    expect(JSON.stringify(receipt)).not.toContain("gateway.example");

    const check = verifyDownloadAuditReceipt(receipt, {
      keyring,
      expectedEvent: SAMPLE_EVENT,
    });
    expect(check).toEqual({ valid: true, reason: null });
  });

  it("enforces authorization for buyer, creator, admin, auditor, and rejects unauthorized callers", () => {
    const keyring = makeKeyring();

    expect(() =>
      issueDownloadAuditReceipt({
        downloadEvent: SAMPLE_EVENT,
        requester: null,
        keyring,
      })
    ).toThrow(/Authentication is required/);

    expect(() =>
      issueDownloadAuditReceipt({
        downloadEvent: SAMPLE_EVENT,
        requester: { walletAddress: "GOTHERUSER999", role: "learner" },
        keyring,
      })
    ).toThrow(/not authorized/);

    const creatorReceipt = issueDownloadAuditReceipt({
      downloadEvent: SAMPLE_EVENT,
      requester: { walletAddress: SAMPLE_EVENT.creatorAddress, role: "creator" },
      keyring,
    });
    expect(verifyDownloadAuditReceipt(creatorReceipt, { keyring }).valid).toBe(
      true
    );

    const auditorReceipt = issueDownloadAuditReceipt({
      downloadEvent: SAMPLE_EVENT,
      requester: { id: "auditor-1", role: "auditor" },
      keyring,
    });
    expect(verifyDownloadAuditReceipt(auditorReceipt, { keyring }).valid).toBe(
      true
    );
  });

  it("fails closed on missing, weak, or revoked keys and detects tampering or mismatch", () => {
    expect(() =>
      loadDownloadReceiptKeyring({
        DOWNLOAD_RECEIPT_KEYS: "short:dG9vc2hvcnQ=",
        DOWNLOAD_RECEIPT_ACTIVE_KEY_ID: "short",
      })
    ).toThrow(/at least 32 bytes/);

    const revokedKeyring = makeKeyring({
      DOWNLOAD_RECEIPT_REVOKED_KEY_IDS: "v1",
    });
    expect(() =>
      issueDownloadAuditReceipt({
        downloadEvent: SAMPLE_EVENT,
        requester: { role: "system" },
        keyring: revokedKeyring,
      })
    ).toThrow(/unavailable or revoked/);

    const keyring = makeKeyring();
    const receipt = issueDownloadAuditReceipt({
      downloadEvent: SAMPLE_EVENT,
      requester: { role: "system" },
      keyring,
    });

    expect(
      verifyDownloadAuditReceipt(
        { ...receipt, bytesServed: 999999 },
        { keyring }
      )
    ).toEqual({ valid: false, reason: "bad_signature" });

    expect(
      verifyDownloadAuditReceipt(receipt, { keyring: revokedKeyring })
    ).toEqual({ valid: false, reason: "key_revoked" });

    expect(
      verifyDownloadAuditReceipt(receipt, {
        keyring,
        expectedEvent: { ...SAMPLE_EVENT, courseId: "different-course" },
      })
    ).toEqual({ valid: false, reason: "event_mismatch" });
  });

  it("supports idempotent retries, transient failure recovery, and conflict rejection", async () => {
    const keyring = makeKeyring();
    const saved = new Map();
    let saveCalls = 0;

    const flakyAdapter = {
      async findByDownloadId(id) {
        return saved.get(id) || null;
      },
      async save(receipt) {
        saveCalls += 1;
        if (saveCalls === 1) {
          const err = new Error("transient storage timeout");
          err.retryable = true;
          throw err;
        }
        saved.set(receipt.downloadId, receipt);
        return receipt;
      },
    };

    const store = createDownloadAuditReceiptStore({
      keyring,
      adapter: flakyAdapter,
      maxRetries: 3,
    });

    const first = await store.issueOrGet({
      downloadEvent: SAMPLE_EVENT,
      requester: { walletAddress: SAMPLE_EVENT.buyerAddress, role: "learner" },
    });
    expect(first.created).toBe(true);
    expect(first.attempts).toBe(2);

    const replay = await store.issueOrGet({
      downloadEvent: SAMPLE_EVENT,
      requester: { walletAddress: SAMPLE_EVENT.buyerAddress, role: "learner" },
    });
    expect(replay.created).toBe(false);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.receipt.signature).toBe(first.receipt.signature);

    await expect(
      store.issueOrGet({
        downloadEvent: { ...SAMPLE_EVENT, courseId: "tampered-course" },
        requester: { walletAddress: SAMPLE_EVENT.buyerAddress, role: "learner" },
      })
    ).rejects.toThrow(/different download metadata/);
  });

  it("supports key rotation and admin revoke-and-reissue recovery", async () => {
    const keyringV1 = makeKeyring({ DOWNLOAD_RECEIPT_ACTIVE_KEY_ID: "v1" });
    const store = createDownloadAuditReceiptStore({ keyring: keyringV1 });

    const issued = await store.issueOrGet({
      downloadEvent: SAMPLE_EVENT,
      requester: { walletAddress: SAMPLE_EVENT.buyerAddress, role: "learner" },
    });

    // Non-privileged learner cannot trigger reissue.
    await expect(
      store.revokeAndReissue({
        downloadId: SAMPLE_EVENT.downloadId,
        requester: { walletAddress: SAMPLE_EVENT.buyerAddress, role: "learner" },
        nextKeyring: makeKeyring({
          DOWNLOAD_RECEIPT_ACTIVE_KEY_ID: "v2",
          DOWNLOAD_RECEIPT_REVOKED_KEY_IDS: "v1",
        }),
      })
    ).rejects.toThrow(/Only admins, auditors, or system operators/);

    // Rotate active key to v2 and revoke v1.
    const rotatedKeyring = makeKeyring({
      DOWNLOAD_RECEIPT_ACTIVE_KEY_ID: "v2",
      DOWNLOAD_RECEIPT_REVOKED_KEY_IDS: "v1",
    });

    const reissued = await store.revokeAndReissue({
      downloadId: SAMPLE_EVENT.downloadId,
      requester: { id: "admin-1", role: "admin" },
      nextKeyring: rotatedKeyring,
      reason: "key_compromise_rotation",
    });

    expect(reissued.receipt.keyId).toBe("v2");
    expect(reissued.receipt.supersedesReceiptId).toBe(issued.receipt.receiptId);
    expect(reissued.superseded.status).toBe("superseded");
    expect(
      verifyDownloadAuditReceipt(reissued.superseded, {
        keyring: rotatedKeyring,
      }).valid
    ).toBe(false);
    expect(
      verifyDownloadAuditReceipt(reissued.receipt, {
        keyring: rotatedKeyring,
        expectedEvent: SAMPLE_EVENT,
      })
    ).toEqual({ valid: true, reason: null });
  });
});
