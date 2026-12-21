import { describe, expect, it } from "vitest";
import { compareEvents, orderEvents } from "./eventOrdering.js";

const ev = (id, ledger, txIndex = 0, opIndex = 0, eventIndex = 0) => ({ id, ledger, txIndex, opIndex, eventIndex });
const EVENTS = [ev("e", 10, 1), ev("a", 9), ev("c", 10, 0, 1), ev("b", 10, 0, 0, 2), ev("d", 10, 0, 0, 1)];

describe("deterministic event ordering (#1293)", () => {
  it("orders by ledger, tx, op, then event index", () => {
    expect(orderEvents(EVENTS).map((e) => e.id)).toEqual(["a", "d", "b", "c", "e"]);
  });

  it("gives the same order regardless of arrival order", () => {
    const forward = orderEvents(EVENTS).map((e) => e.id);
    const reversed = orderEvents([...EVENTS].reverse()).map((e) => e.id);
    expect(reversed).toEqual(forward);
  });

  it("breaks full ties by id and drops duplicates", () => {
    const out = orderEvents([ev("z", 1), ev("m", 1), ev("m", 1)]);
    expect(out.map((e) => e.id)).toEqual(["m", "z"]);
  });

  it("resumes strictly after a checkpoint without replaying earlier events", () => {
    const checkpoint = ev("d", 10, 0, 0, 1);
    expect(orderEvents(EVENTS, checkpoint).map((e) => e.id)).toEqual(["b", "c", "e"]);
    expect(compareEvents(checkpoint, checkpoint)).toBe(0);
  });
});
