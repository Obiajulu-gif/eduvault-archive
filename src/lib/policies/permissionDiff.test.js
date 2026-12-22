import { describe, expect, it } from "vitest";
import { previewPermissionDiff } from "./permissionDiff.js";

const current = { admin: ["read", "write", "delete"], editor: ["read", "write"] };

describe("permission diff preview (#1260)", () => {
  it("reports grants and revokes per role and names affected users", () => {
    const proposed = { admin: ["read", "write"], editor: ["read", "write", "publish"] };
    const res = previewPermissionDiff(current, proposed, [
      { userId: "u2", role: "admin" },
      { userId: "u1", role: "admin" },
      { userId: "u3", role: "editor" },
    ]);
    expect(res.changes).toEqual([
      { role: "admin", granted: [], revoked: ["delete"] },
      { role: "editor", granted: ["publish"], revoked: [] },
    ]);
    expect(res.affectedUsers.map((u) => u.userId)).toEqual(["u1", "u2"]);
    expect(res.hasEscalation).toBe(true);
  });

  it("detects a no-op change", () => {
    expect(previewPermissionDiff(current, structuredClone(current)).isNoop).toBe(true);
  });

  it("handles roles added or removed entirely", () => {
    const res = previewPermissionDiff(current, { editor: ["read", "write"], auditor: ["read"] });
    expect(res.changes).toEqual([
      { role: "admin", granted: [], revoked: ["delete", "read", "write"] },
      { role: "auditor", granted: ["read"], revoked: [] },
    ]);
  });

  it("does not mutate its inputs", () => {
    const frozen = Object.freeze({ admin: Object.freeze(["read"]) });
    expect(() => previewPermissionDiff(frozen, { admin: [] })).not.toThrow();
  });
});
