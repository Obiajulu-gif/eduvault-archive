import { describe, expect, it, vi } from "vitest";
import { exportPayoutDisputeEvidence } from "../src/lib/disputeEvidenceExport.js";

describe("exportPayoutDisputeEvidence", () => {
  it("exports dispute evidence with PII redacted for authorized roles", async () => {
    const result = await exportPayoutDisputeEvidence(
      {
        disputeId: "disp-1",
        payoutId: "pay-1",
        amount: "500",
        evidence: {
          reason: "duplicate_claim",
          claimant: { name: "Ada", email: "ada@example.com", phone: "+15551234" },
        },
      },
      { requesterRole: "arbiter" },
    );

    expect(result.disputeId).toBe("disp-1");
    expect(result.evidence.reason).toBe("duplicate_claim");
    expect(result.evidence.claimant.email).toBe("[REDACTED]");
    expect(result.evidence.claimant.phone).toBe("[REDACTED]");
    expect(result.redactedFields).toEqual(["claimant.email", "claimant.phone"]);
  });

  it("rejects unauthorized roles", async () => {
    await expect(
      exportPayoutDisputeEvidence(
        { disputeId: "disp-1", payoutId: "pay-1" },
        { requesterRole: "student" },
      ),
    ).rejects.toThrow("Unauthorized");
  });

  it("retries transient fetchEvidence failures and succeeds", async () => {
    const fetchEvidence = vi
      .fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ email: "user@example.com", note: "ok" });

    const result = await exportPayoutDisputeEvidence(
      { disputeId: "disp-2", payoutId: "pay-2" },
      { requesterRole: "admin", fetchEvidence, maxRetries: 2 },
    );

    expect(fetchEvidence).toHaveBeenCalledTimes(2);
    expect(result.evidence).toEqual({ email: "[REDACTED]", note: "ok" });
  });
});
