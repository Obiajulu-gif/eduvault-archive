/**
 * Deployment rollback verification (#1259).
 *
 * After a rollback, the running state must match the last known-good release.
 * `verifyRollback` compares the observed deployment against that release and
 * lists every mismatch, so a rollback is only declared done when nothing is
 * left behind (wrong version, leftover migrations, flags still on).
 *
 * Migrations are never auto-reverted: applied migrations newer than the target
 * release are reported as `manualAction` instead of being silently ignored.
 */
export function verifyRollback({ target, observed }) {
  const problems = [];
  const manualAction = [];

  if (observed.version !== target.version) {
    problems.push(`version is ${observed.version}, expected ${target.version}`);
  }
  if (target.commit && observed.commit !== target.commit) {
    problems.push(`commit is ${observed.commit}, expected ${target.commit}`);
  }
  for (const flag of observed.enabledFlags ?? []) {
    if (!(target.enabledFlags ?? []).includes(flag)) problems.push(`flag "${flag}" still enabled`);
  }
  const targetMigrations = new Set(target.migrations ?? []);
  for (const m of observed.migrations ?? []) {
    if (!targetMigrations.has(m)) manualAction.push(`migration ${m} is newer than the target release`);
  }
  if (observed.healthy !== true) problems.push("health check failing");

  return { ok: problems.length === 0, problems, manualAction };
}
