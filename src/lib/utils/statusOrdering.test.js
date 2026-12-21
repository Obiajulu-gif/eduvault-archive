import { describe, expect, it } from "vitest";
import { sortMixedStatus } from "./statusOrdering.js";

const item = (id, status, updatedAt) => ({ id, status, updatedAt });

describe("mixed-status ordering (#1256)", () => {
  const items = [
    item("c", "approved", "2026-01-01"),
    item("a", "pending", "2026-01-01"),
    item("b", "pending", "2026-02-01"),
    item("d", "mystery", "2026-03-01"),
    item("e", "active", "2026-01-05"),
  ];

  it("orders by status priority then newest first", () => {
    expect(sortMixedStatus(items).map((i) => i.id)).toEqual(["b", "a", "e", "c", "d"]);
  });

  it("is deterministic for any input order and does not mutate the input", () => {
    const copy = [...items];
    const expected = sortMixedStatus(items).map((i) => i.id);
    expect(sortMixedStatus([...items].reverse()).map((i) => i.id)).toEqual(expected);
    expect(items).toEqual(copy);
  });

  it("falls back to id for equal status and date, and tolerates bad dates", () => {
    const out = sortMixedStatus([item("z", "active", "nope"), item("m", "active", undefined)]);
    expect(out.map((i) => i.id)).toEqual(["m", "z"]);
  });
});
