export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongodb'
import { requirePermission } from '@/lib/api/auth'
import { auditLog } from '@/lib/api/audit'
import { recordAdminAction } from '@/lib/db/adminAudit'
import { ADMIN_AUDIT_ACTIONS } from '@/lib/db/schemas/auditLog'
import {
  buildReactivationPatch,
  buildSuspensionPatch,
  setCreatorSuspendedFlag,
} from '@/lib/auth/suspension'
import { sendSuspensionEmail, sendReactivationEmail } from '@/lib/email/suspensionNotifier'
import { appendAuditRecord } from '@/lib/backend/auditLedger'
import { enqueueMaterialSearchProjection } from '@/lib/backend/materialSearchProjection'
import { notify } from '@/lib/notifications/notifications'
import { computePermissionDiff, isBroadChange } from '@/lib/auth/permissionDiff'
import { revokeUserSessions, SECURITY_EVENT_TYPES } from '@/lib/auth/sessionRevocation'
import { invalidateCatalogCache } from '@/lib/cache/redis'
import {
  PERMISSION_CHANGE,
  catalogCacheTarget,
  permissionInvalidator,
  subjectIdsOf,
} from '@/lib/cache/permissionInvalidation'

permissionInvalidator.register(catalogCacheTarget(invalidateCatalogCache))

async function getAdminUser(request) {
  const cookieHeader = request.headers.get('cookie') || ''
  const cookieMatch = cookieHeader.match(/auth_token=([^;]+)/)
  const token = cookieMatch ? decodeURIComponent(cookieMatch[1]) : null
  if (!token) return null
  const verification = await verifyDashboardToken(token, process.env.JWT_SECRET)
  if (!verification.valid) return null
  return verification.payload
}

/**
 * POST /api/admin/users/suspend
 *
 * Body:
 *   {
 *     userId: string,          // MongoDB _id of the target user
 *     action: "suspend" | "reactivate",
*     reason?: string,          // Required when action === "suspend"
 *     confirmBroad?: boolean,      // Required when the permission diff is broad
 *     preview?: boolean          // When true, returns the diff without applying
 *     expectedPermissionsHash?: string // Stale-policy guard from a prior preview
 *     approval: { reason, scope, actor, expiresAt }
 *   }
 *
 * Suspends or reactivates a user account and dispatches a notification email.
* Both directions are protected maintainer actions and require a role-scoped
 * approval with a reason, actor, and future expiry.
 * Before applying, computes a before/after permission diff and requires
 * explicit confirmation for broad changes.
 */
export async function POST(request) {
  try {
    const authorization = await requirePermission(request, 'admin:users:manage')
    if (!authorization.ok) {
      return NextResponse.json({ error: 'Forbidden' }, { status: authorization.status })
    }
    const admin = authorization.user

    const body = await request.json()
const { userId, action, reason, confirmBroad, preview, expectedPermissionsHash, approval } = body

    if (!userId || !action) {
      return NextResponse.json({ error: 'userId and action are required.' }, { status: 400 })
    }

    if (!['suspend', 'reactivate'].includes(action)) {
      return NextResponse.json({ error: 'action must be "suspend" or "reactivate".' }, { status: 400 })
    }

    if (action === 'suspend' && !reason) {
      return NextResponse.json({ error: 'reason is required when suspending an account.' }, { status: 400 })
    }

    if (!ObjectId.isValid(userId)) {
      return NextResponse.json({ error: 'Invalid userId.' }, { status: 400 })
    }

    const isSuspending = action === 'suspend'
    const requiredScope = isSuspending ? APPROVAL_SCOPES.USER_SUSPEND : APPROVAL_SCOPES.USER_REACTIVATE
    const validation = validateApproval({ approval, requiredScope, actor: admin.sub })
    if (!validation.valid) {
      return NextResponse.json({ error: validation.code }, { status: 403 })
    }

    const db = await getDb()
    const users = db.collection('users')
    const targetUser = await users.findOne({ _id: new ObjectId(userId) })

    if (!targetUser) {
      return NextResponse.json({ error: 'User not found.' }, { status: 404 })
    }

    const newStatus = isSuspending ? 'suspended' : 'active'

    // Compute the before/after permission diff for the target actor. This is the
    // gate that decides whether the change is broad and whether the caller has seen
    // the current policy state.
    const diff = await computePermissionDiff({ db, user: targetUser, action })

    if (expectedPermissionsHash && expectedPermissionsHash !== diff.beforeHash) {
      auditLog({
        event: 'permission_diff_stale',
        route: 'admin/users/suspend',
        method: 'POST',
        status: 409,
        actor: admin.sub,
        target: userId,
        reason: 'stale_policy',
      })
      return NextResponse.json(
        {
          error: 'Permission policy changed since preview. Re-preview before applying.',
          code: 'STALE_POLICY',
          diff,
        },
        { status: 409 }
      )
    }

    const broad = isBroadChange(diff)

    if (preview) {
      return NextResponse.json({ success: true, preview: true, broad, diff })
    }

    if (broad && !confirmBroad) {
      auditLog(
        {
          event: 'permission_diff_confirmation_required',
          route: 'admin/users/suspend',
          method: 'POST',
          status: 428,
          actor: admin.sub,
          target: userId,
          reason: 'confirmation_required',
        }
      )
      return NextResponse.json(
        {
          error: 'This change is broad and requires explicit confirmation.',
          code: 'CONFIRMATION_REQUIRED',
          broad: true,
          diff,
        },
        { status: 428 }
      )
    }

    await users.updateOne(
      { _id: new ObjectId(userId) },
      {
        $set: isSuspending
          ? buildSuspensionPatch({ suspendedBy: admin.sub, reason })
          : buildReactivationPatch({ reactivatedBy: admin.sub }),
      }
    )

    if (isSuspending) {
      await revokeUserSessions(db, userId, {
        eventType: SECURITY_EVENT_TYPES.ACCOUNT_SUSPENDED,
        reason: reason || "Account suspended by administrator",
        actor: admin.sub,
      })
    }

    // Failures are queued for retry; the committed status change is not undone.
    await permissionInvalidator
      .invalidate(
        {
          type: isSuspending ? PERMISSION_CHANGE.ACCOUNT_SUSPENDED : PERMISSION_CHANGE.ACCOUNT_REACTIVATED,
          subjectIds: subjectIdsOf(targetUser),
        },
        { actor: { id: admin.sub, role: 'admin' } },
      )
      .catch((error) => console.error('permission cache invalidation failed:', error.code || error.message))

    // Hide (or restore) the creator's listings. Denormalised onto each material
    // so public discovery stays one indexed query instead of a per-result
    // lookup against users.
    const listings = await setCreatorSuspendedFlag( {
      db,
      user: targetUser,
      suspended: isSuspending,
    })
    for (const material of listings.materials || []) {
      await enqueueMaterialSearchProjection({
        db,
        material,
        reason: isSuspending ? 'creator_suspended' : 'creator_reactivated',
      })
    }

    // Append the durable audit row before responding. Awaited on purpose: an
    // admin action that cannot be attributed must not be reported as success.
    await recordAdminAction({
      db,
      adminId: admin.sub,
      targetUser: userId,
      action: isSuspending
        ? ADMIN_AUDIT_ACTIONS.USER_SUSPENDED
        : ADMIN_AUDIT_ACTIONS.USER_REACTIVATED,
      reason,
      metadata: {
        listingsUpdated: listings.modified,
        previousStatus: targetUser.status ?? null,
        permissionDiff: diff,
        broad,
      },
    })

    await appendAuditRecord({
      db,
      operationId: request.headers.get('x-idempotency-key') || `${action}:${userId}:${targetUser.status || 'active'}:${admin.sub}`,
      actor: admin.sub,
      action: `user.${action}`,
      target: { type: 'user', id: userId },
      intent: { action, reason, confirmBroad: Boolean(confirmBroad), broad },
      result: { status: newStatus, listingsUpdated: listings.modified, diff },
      reason,
      approval: validation.approval,
    })

    auditLog({
      event: isSuspending ? 'user_suspended' : 'user_reactivated',
      route: 'admin/users/suspend',
      method: 'POST',
      status: 200,
      actor: admin.sub,
      target: userId,
      reason: reason || null,
    })

    // Dispatch notification email — non-blocking; log failures without failing the request
    const recipientEmail = targetUser.email
    const recipientName = targetUser.fullName || targetUser.name || 'there'

    let emailSent = false
    if (recipientEmail) {
      try {
        if (isSuspending) {
          await sendSuspensionEmail({ to: recipientEmail, name: recipientName, reason })
        } else {
          await sendReactivationEmail({ to: recipientEmail, name: recipientName })
        }
        emailSent = true
        console.log(JSON.stringify({ level: 'info', event: 'suspension_email_sent', to: recipientEmail, action, timestamp: new Date().toISOString() }))
      } catch (emailErr) {
        console.error(JSON.stringify({ level: 'error', event: 'suspension_email_failed', to: recipientEmail, error: emailErr.message, timestamp: new Date().toISOString() }))
      }
    }

    // #776: in-app notification for the account state change. The recipient is
    // the target user's own id, so this is the one workflow that can notify
    // directly (it already has the session user id, not just a wallet address).
    // Gated behind the critical-lifecycle flag; failures never block the action.
    try {
      await notify(db, {
        recipient: userId,
        type: isSuspending ? 'account_suspended' : 'account_reactivated',
        dedupeKey: `account:${action}:${userId}`,
        title: isSuspending ? 'Account suspended' : 'Account reactivated',
        message: isSuspending
          ? `Your account was suspended. Reason: ${reason}. Contact support if you believe this is a mistake.`
          : 'Your account was reactivated. You can now use all features again.',
        link: isSuspending ? '/support' : '/dashboard',
      })
    } catch (notifyErr) {
      console.error(JSON.stringify({ level: 'error', event: 'suspension_notification_failed', target: userId, error: notifyErr.message, timestamp: new Date().toISOString() }))
    }

    return NextResponse.json({
      success: true,
      status: newStatus,
      isSuspended: isSuspending,
      listingsUpdated: listings.modified,
      emailSent,
      broad,
      diff,
    })
  } catch (err) {
    auditLog( { event: 'user_suspend_error', route: 'admin/users/suspend', method: 'POST', status: 500, reason: err.message })
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 })
  }
}
