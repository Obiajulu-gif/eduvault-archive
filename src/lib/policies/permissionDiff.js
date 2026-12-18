/**
 * Permission-diff preview before policy changes (#1260).
 *
 * A policy maps role -> list of permissions. `previewPermissionDiff` shows what
 * a change would grant and revoke per role, and which currently-assigned users
 * would lose access, without applying anything. Escalations (new grants to a
 * role) are flagged so a reviewer sees them first.
 */
export function previewPermissionDiff(current, proposed, assignments = []) {
  const roles = [...new Set([...Object.keys(current), ...Object.keys(proposed)])].sort();
  const changes = [];
  for (const role of roles) {
    const before = new Set(current[role] ?? []);
    const after = new Set(proposed[role] ?? []);
    const granted = [...after].filter((p) => !before.has(p)).sort();
    const revoked = [...before].filter((p) => !after.has(p)).sort();
    if (granted.length || revoked.length) changes.push({ role, granted, revoked });
  }
  const affectedUsers = assignments
    .filter(({ role }) => changes.some((c) => c.role === role && c.revoked.length))
    .map(({ userId, role }) => ({
      userId,
      role,
      loses: changes.find((c) => c.role === role).revoked,
    }))
    .sort((a, b) => a.userId.localeCompare(b.userId));
  return {
    changes,
    affectedUsers,
    hasEscalation: changes.some((c) => c.granted.length > 0),
    isNoop: changes.length === 0,
  };
}
