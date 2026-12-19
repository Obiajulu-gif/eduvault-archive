export async function runSyntheticJourneyMonitor({
  authorized,
  executeStep,
  maxRetries = 2,
}) {
  if (!authorized) {
    return { status: "unauthorized", attempts: 0, recovered: false };
  }
  let attempts = 0;
  let lastError = null;
  while (attempts <= maxRetries) {
    attempts += 1;
    try {
      const result = await executeStep(attempts);
      return {
        status: "passed",
        attempts,
        recovered: attempts > 1,
        result,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return { status: "failed", attempts, recovered: false, error: lastError };
}

export async function recoverPartialJourneyFailure({
  authorized,
  steps,
  rollbackStep,
}) {
  if (!authorized) {
    return { status: "unauthorized", completed: [], rolledBack: [] };
  }
  const completed = [];
  for (const step of steps) {
    try {
      await step.run();
      completed.push(step.id);
    } catch (error) {
      const rolledBack = [];
      for (const id of [...completed].reverse()) {
        await rollbackStep(id);
        rolledBack.push(id);
      }
      return {
        status: "rolled_back",
        failedStep: step.id,
        error: error instanceof Error ? error.message : String(error),
        completed,
        rolledBack,
      };
    }
  }
  return { status: "completed", completed, rolledBack: [] };
}

export function runReleaseRollbackSmokeCheck({
  currentRelease,
  previousRelease,
  healthCheck,
}) {
  if (!previousRelease) {
    return { ok: false, activeRelease: currentRelease, reason: "missing_previous_release" };
  }
  const currentHealthy = healthCheck(currentRelease);
  if (currentHealthy) {
    return { ok: true, activeRelease: currentRelease, rolledBack: false };
  }
  const rollbackHealthy = healthCheck(previousRelease);
  return {
    ok: rollbackHealthy,
    activeRelease: rollbackHealthy ? previousRelease : currentRelease,
    rolledBack: rollbackHealthy,
  };
}

export function createRareFailureSeedFixtures() {
  return [
    {
      fixtureId: "rare-auth-token-expired",
      category: "authorization",
      retryable: false,
      expectedStatus: 401,
      recoveryAction: "reauthenticate",
    },
    {
      fixtureId: "rare-partial-upload-commit",
      category: "partial_failure",
      retryable: true,
      expectedStatus: 409,
      recoveryAction: "rollback_and_retry",
    },
    {
      fixtureId: "rare-upstream-timeout",
      category: "timeout",
      retryable: true,
      expectedStatus: 504,
      recoveryAction: "exponential_backoff",
    },
  ];
}
