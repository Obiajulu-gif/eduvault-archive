import { describe, expect, it } from "vitest";
import {
  createEvidenceProvenance,
  verifyEvidenceProvenance,
} from "../src/lib/evidenceProvenance.js";

describe("evidenceProvenance", () => {
  it("creates and verifies canonical SHA-256 provenance for imported evidence", () => {
    const payload = { b: 2, a: 1 };
    const prov = createEvidenceProvenance(payload, {
      importerRole: "archivist",
      sourceUri: "ipfs://bafybeigdyrzt",
    });

    expect(prov.algorithm).toBe("sha256");
    expect(verifyEvidenceProvenance({ a: 1, b: 2 }, prov.digest)).toBe(true);
    expect(verifyEvidenceProvenance({ a: 1, b: 3 }, prov.digest)).toBe(false);
  });

  it("rejects unauthorized importers and missing sourceUri", () => {
    expect(() =>
      createEvidenceProvenance({ a: 1 }, { importerRole: "guest", sourceUri: "ipfs://x" }),
    ).toThrow("Unauthorized");
    expect(() =>
      createEvidenceProvenance({ a: 1 }, { importerRole: "admin" }),
    ).toThrow("sourceUri");
  });
});
