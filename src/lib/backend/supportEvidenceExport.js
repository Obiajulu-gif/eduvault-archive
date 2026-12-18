/**
 * Privacy-safe support evidence export (#1276).
 *
 * A support case (`supportTimeline.js`) is a hash-chained record of what a
 * learner reported and what maintainers did about it. People ask for it as
 * evidence: the learner for a dispute or chargeback, a maintainer for an
 * escalation to the storage or payments team. Handing over the raw document
 * is unsafe: free text can carry emails, wallet addresses or pasted tokens,
 * private maintainer notes must never reach the learner, and actor ids link
 * the case to real accounts.
 *
 * This module turns one case into an evidence bundle built by the existing
 * redaction pipeline (`src/lib/audit/evidenceBundle.js`):
 *
 *   - Audience is derived from the session, never from the request. The case
 *     owner gets the `user` view; an admin gets the `maintainer` view. Anyone
 *     else gets 404, the same answer as for a case that does not exist.
 *   - The user view contains only user-visible events, renumbered 1..n, with
 *     no timeline hashes or original sequence numbers: gaps in either would
 *     reveal that private notes exist (the same rule `readCase` applies).
 *   - The maintainer view contains every event. Private note text is replaced
 *     by a redaction marker; the timeline hash and sequence of each event are
 *     kept so the export can be checked against the stored case.
 *   - Actor ids become keyed pseudonyms. Inline emails, wallet addresses,
 *     JWTs, bearer tokens and Stellar secret seeds in free text are masked.
 *   - The stored timeline is verified before export. A tampered case is not
 *     exported as evidence (409 TIMELINE_INTEGRITY_FAILURE).
 *   - The finished bundle is re-verified (hash chain + leak scan) before it
 *     is returned. Any failure aborts the export instead of returning a
 *     partially safe document.
 *   - Transient database errors are retried with backoff; authorization and
 *     integrity failures are not.
 *
 * Exports are built on demand and never stored, so there is nothing to roll
 * back: disabling the route or unsetting SUPPORT_EVIDENCE_BUNDLE_KEY stops
 * exports immediately. See docs/support-evidence-export.md.
 */

import { buildEvidenceBundle, MIN_BUNDLE_KEY_LENGTH, verifyEvidenceBundle } from '../audit/evidenceBundle.js';
import { actorId, text, TrustError } from './trustRecords.js';
import { verifyTimeline } from './supportTimeline.js';

export const SUPPORT_EVIDENCE_FORMAT = 'eduvault.support-evidence.v1';

export const SUPPORT_EVIDENCE_AUDIENCE = Object.freeze({
  USER: 'user',
  MAINTAINER: 'maintainer',
});

const PRIVATE_NOTE_MARKER = '[REDACTED:private-note]';
const NON_RETRYABLE = new Set(['NOT_FOUND', 'FORBIDDEN', 'INVALID_INPUT', 'TIMELINE_INTEGRITY_FAILURE']);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolve the server-side bundle key; exports fail closed when it is missing or weak. */
export function resolveSupportEvidenceKey(env = process.env) {
  const key = env.SUPPORT_EVIDENCE_BUNDLE_KEY;
  if (typeof key !== 'string' || key.length < MIN_BUNDLE_KEY_LENGTH) {
    throw new TrustError('EVIDENCE_EXPORT_UNCONFIGURED', 503);
  }
  return key;
}

function isRetryable(error) {
  if (error instanceof TrustError) return !NON_RETRYABLE.has(error.code) && error.status >= 500;
  return true;
}

async function loadCase(db, id, { retries, delayMs, sleep }) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await db.collection('support_cases').findOne({ _id: id });
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === retries) break;
      await sleep(delayMs * 2 ** attempt);
    }
  }
  const unavailable = new TrustError('SUPPORT_UNAVAILABLE', 503);
  unavailable.cause = lastError;
  throw unavailable;
}

function audienceFor(record, user) {
  if (user?.role === 'admin') return SUPPORT_EVIDENCE_AUDIENCE.MAINTAINER;
  if (record.owner === actorId(user)) return SUPPORT_EVIDENCE_AUDIENCE.USER;
  return null;
}

function participantRole(record, actor) {
  return actor === record.owner ? 'owner' : 'maintainer';
}

function userViewEvents(record) {
  return record.events
    .filter((event) => event.visibility === 'user')
    .map((event, index) => ({
      id: `${record._id}:${index + 1}`,
      type: `support.${event.type}`,
      occurredAt: event.at,
      account: event.actor,
      role: participantRole(record, event.actor),
      content: event.content,
    }));
}

function maintainerViewEvents(record) {
  return record.events.map((event) => {
    const isPrivate = event.visibility !== 'user';
    return {
      id: `${record._id}:${event.sequence}`,
      type: `support.${event.type}`,
      occurredAt: event.at,
      account: event.actor,
      role: participantRole(record, event.actor),
      visibility: event.visibility,
      sequence: event.sequence,
      timelineHash: event.hash,
      // Private notes are kept as evidence that they exist, never as text.
      content: isPrivate ? PRIVATE_NOTE_MARKER : event.content,
    };
  });
}

/**
 * Build a privacy-safe evidence export for one support case.
 *
 * @param {object} params
 * @param {object} params.db
 * @param {object} params.user        Authenticated session user.
 * @param {string} params.id          Support case id.
 * @param {string} [params.bundleKey] Defaults to SUPPORT_EVIDENCE_BUNDLE_KEY.
 * @param {Date|string} [params.now]
 * @param {number} [params.retries=2]
 * @param {number} [params.delayMs=25]
 * @param {(ms: number) => Promise<void>} [params.sleep]
 */
export async function exportSupportEvidence({
  db,
  user,
  id,
  bundleKey,
  now = new Date(),
  retries = 2,
  delayMs = 25,
  sleep = defaultSleep,
} = {}) {
  const caseId = text(id, 200);
  const requester = actorId(user);
  const key = bundleKey ?? resolveSupportEvidenceKey();
  if (typeof key !== 'string' || key.length < MIN_BUNDLE_KEY_LENGTH) {
    throw new TrustError('EVIDENCE_EXPORT_UNCONFIGURED', 503);
  }

  const record = await loadCase(db, caseId, { retries, delayMs, sleep });
  if (!record) throw new TrustError('NOT_FOUND', 404);
  const audience = audienceFor(record, user);
  if (!audience) throw new TrustError('NOT_FOUND', 404);
  if (!verifyTimeline(record)) throw new TrustError('TIMELINE_INTEGRITY_FAILURE');

  const maintainerView = audience === SUPPORT_EVIDENCE_AUDIENCE.MAINTAINER;
  const events = maintainerView ? maintainerViewEvents(record) : userViewEvents(record);

  let bundle;
  try {
    bundle = buildEvidenceBundle({
      investigationId: `support-case:${record._id}`,
      events,
      bundleKey: key,
      requestedBy: { id: requester, role: audience },
      subject: record.owner,
      now,
    });
  } catch (error) {
    const failed = new TrustError('EVIDENCE_EXPORT_FAILED', 500);
    failed.cause = error;
    throw failed;
  }

  const verification = verifyEvidenceBundle(bundle);
  if (!verification.valid) {
    const unsafe = new TrustError('EVIDENCE_EXPORT_UNSAFE', 500);
    unsafe.details = verification.errors;
    throw unsafe;
  }

  return {
    format: SUPPORT_EVIDENCE_FORMAT,
    audience,
    case: {
      id: record._id,
      state: record.state,
      integrity: 'verified',
      ...(maintainerView ? { revision: record.revision, head: record.head } : {}),
    },
    bundle,
  };
}
