import { describe, expect, it } from "vitest";
import { verifyArchivedRestore } from "../src/lib/restoreVerification.js";

describe("verifyArchivedRestore", () => {
  it("verifies a restored record with identical canonical payload", () => {
    const res = verifyArchivedRestore(
      { recordId: "rec-1", payload: { b: 2, a: 1 } },
      { recordId: "rec-1", payload: { a: 1, b: 2 } },
      { actorRole: "archivist" },
    );

    expect(res.verified).toBe(true);
    expect(res.recordId).toBe("rec-1");
    expect(typeof res.digest).toBe("string");
  });

  it("detects payload corruption and recordId mismatch", () => {
    const mismatch = verifyArchivedRestore(
      { recordId: "rec-1", payload: { a: 1 } },
      { recordId: "rec-2", payload: { a: 1 } },
      { actorRole: "admin" },
    );
    expect(mismatch).toEqual({
      verified: false,
      recordId: "rec-1",
      reason: "record_id_mismatch",
    });

    const corrupted = verifyArchivedRestore(
      { recordId: "rec-1", payload: { a: 1 } },
      { recordId: "rec-1", payload: { a: 99 } },
      { actorRole: "admin" },
    );
    expect(corrupted).toEqual({
      verified: false,
      recordId: "rec-1",
      reason: "payload_digest_mismatch",
    });
  });

  it("rejects unauthorized actors", () => {
    expect(() =>
      verifyArchivedRestore(
        { recordId: "rec-1", payload: {} },
        { recordId: "rec-1", payload: {} },
        { actorRole: "student" },
      ),
    ).toThrow("Unauthorized");
  });
});
