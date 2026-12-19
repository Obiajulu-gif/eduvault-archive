import { describe, expect, it } from "vitest";
import { replayStateChanges } from "../src/lib/deterministicReplay.js";

describe("replayStateChanges", () => {
  it("produces the same final state regardless of concurrent event arrival order", () => {
    const eventsA = [
      { eventId: "e2", seq: 2, actorRole: "admin", nextStatus: "archived" },
      { eventId: "e1", seq: 1, actorRole: "system", nextStatus: "active" },
    ];
    const eventsB = [eventsA[1], eventsA[0]];

    const resA = replayStateChanges({ status: "pending", version: 0 }, eventsA);
    const resB = replayStateChanges({ status: "pending", version: 0 }, eventsB);

    expect(resA).toEqual(resB);
    expect(resA.state).toEqual({ status: "archived", version: 2 });
    expect(resA.applied).toEqual(["e1", "e2"]);
  });

  it("rejects duplicate retries, unauthorized actors, and invalid transitions", () => {
    const events = [
      { eventId: "e1", seq: 1, actorRole: "student", nextStatus: "active" },
      { eventId: "e2", seq: 2, actorRole: "admin", nextStatus: "active" },
      { eventId: "e2", seq: 2, actorRole: "admin", nextStatus: "active" },
      { eventId: "e3", seq: 3, actorRole: "admin", nextStatus: "pending" },
    ];

    const res = replayStateChanges({ status: "pending", version: 0 }, events);

    expect(res.state).toEqual({ status: "active", version: 1 });
    expect(res.applied).toEqual(["e2"]);
    expect(res.rejected).toEqual([
      { eventId: "e1", reason: "unauthorized" },
      { eventId: "e2", reason: "duplicate_retry" },
      { eventId: "e3", reason: "invalid_transition" },
    ]);
  });
});
