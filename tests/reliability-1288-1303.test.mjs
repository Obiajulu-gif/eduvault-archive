import assert from "node:assert/strict";
import test from "node:test";
import {
  createRareFailureSeedFixtures,
  recoverPartialJourneyFailure,
  runReleaseRollbackSmokeCheck,
  runSyntheticJourneyMonitor,
} from "../src/lib/reliability/journeyRecovery.mjs";

test("synthetic journey monitor handles normal, retry, failure, and auth paths (#1288)", async () => {
  const unauth = await runSyntheticJourneyMonitor({
    authorized: false,
    executeStep: async () => "ok",
  });
  assert.equal(unauth.status, "unauthorized");

  let calls = 0;
  const retried = await runSyntheticJourneyMonitor({
    authorized: true,
    maxRetries: 2,
    executeStep: async () => {
      calls += 1;
      if (calls < 2) throw new Error("transient");
      return "done";
    },
  });
  assert.equal(retried.status, "passed");
  assert.equal(retried.recovered, true);

  const failed = await runSyntheticJourneyMonitor({
    authorized: true,
    maxRetries: 1,
    executeStep: async () => {
      throw new Error("hard_fail");
    },
  });
  assert.equal(failed.status, "failed");
});

test("partial failure recovery rolls back completed steps in reverse order (#1303)", async () => {
  const rolledBack = [];
  const res = await recoverPartialJourneyFailure({
    authorized: true,
    steps: [
      { id: "step-1", run: async () => {} },
      { id: "step-2", run: async () => { throw new Error("boom"); } },
    ],
    rollbackStep: async (id) => {
      rolledBack.push(id);
    },
  });
  assert.equal(res.status, "rolled_back");
  assert.deepEqual(rolledBack, ["step-1"]);
});

test("release smoke test verifies rollback path when candidate is unhealthy (#1298)", () => {
  const res = runReleaseRollbackSmokeCheck({
    currentRelease: "v2.0.0",
    previousRelease: "v1.9.0",
    healthCheck: (rel) => rel === "v1.9.0",
  });
  assert.equal(res.ok, true);
  assert.equal(res.rolledBack, true);
  assert.equal(res.activeRelease, "v1.9.0");
});

test("rare failure seed fixtures cover auth, partial failure, and timeout cases (#1300)", () => {
  const fixtures = createRareFailureSeedFixtures();
  assert.equal(fixtures.length, 3);
  assert.deepEqual(
    fixtures.map((f) => f.category),
    ["authorization", "partial_failure", "timeout"],
  );
});
