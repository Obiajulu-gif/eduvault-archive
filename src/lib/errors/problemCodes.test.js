import { describe, expect, it } from "vitest";
import { PROBLEM_CODES, resolveProblemCode, validateRegistry } from "./problemCodes.js";

describe("stable problem-details codes (#1261)", () => {
  it("has a healthy registry", () => {
    expect(validateRegistry()).toEqual([]);
  });

  it("pins the existing codes so a rename or removal fails the build", () => {
    expect(Object.keys(PROBLEM_CODES).sort()).toEqual([
      "EV-AUTH-001",
      "EV-AUTH-002",
      "EV-RATE-001",
      "EV-RES-001",
      "EV-RES-002",
      "EV-SYS-001",
      "EV-SYS-002",
      "EV-VAL-001",
      "EV-VAL-002",
    ]);
  });

  it("flags malformed and reused-deprecated codes", () => {
    expect(validateRegistry({ "bad-code": {} }, [])).toEqual(["bad-code: bad format"]);
    expect(validateRegistry({ "EV-OLD-001": {} }, ["EV-OLD-001"])).toEqual(["EV-OLD-001: deprecated code reused"]);
  });

  it("degrades unknown codes to the generic system error", () => {
    expect(resolveProblemCode("EV-NOPE-999")).toMatchObject({ code: "EV-SYS-001", status: 500 });
    expect(resolveProblemCode("EV-RES-001")).toMatchObject({ code: "EV-RES-001", status: 404 });
  });
});
