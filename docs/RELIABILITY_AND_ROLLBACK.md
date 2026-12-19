# Reliability, Recovery, and Rollback Guide

- **Synthetic Journey Monitoring (`runSyntheticJourneyMonitor`)**: Exercises normal, unauthorized, transient-failure, and retry paths for critical user journeys.
- **Partial Failure Recovery (`recoverPartialJourneyFailure`)**: Executes multi-step workflows and rolls back completed steps in reverse order if a downstream step fails.
- **Release Rollback Smoke Checks (`runReleaseRollbackSmokeCheck`)**: Verifies fallback to the previous release when a candidate release fails health verification.
- **Rare Failure Seed Fixtures (`createRareFailureSeedFixtures`)**: Provides deterministic fixtures for authorization expiration, partial upload commits, and upstream timeouts.
