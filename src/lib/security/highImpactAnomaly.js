import { assertRiskScoringAuthorized } from "./riskScoring.js";

/**
 * Anomaly detection for suspicious high-impact actions (#1306).
 *
 * `riskScoring` judges one action at a time and `sensitiveAccessLog` watches
 * field reads. This module looks at the *sequence* of high-impact actions an
 * actor performed, taken from the tamper-evident audit ledger, and reports:
 *
 *   burst              more than `burstCount` high-impact actions in `windowMs`
 *   repeated_denials   `denialCount`+ denied/failed attempts in `windowMs`
 *   self_escalation    a privilege change whose target is the actor itself
 *   identity_then_money  an identity (wallet) change followed within
 *                      `chainWindowMs` by a refund or data export, the usual
 *                      account-takeover shape
 *
 * Signals carry counts, timestamps and event ids only: never payloads, reasons
 * or any value from the ledger row. Detection is advisory; callers decide
 * whether to flag, step up or block.
 *
 * Complexity: O(n log n) time (per-actor sort, then linear sliding windows)
 * and O(n) space for n <= `maxEvents`; the scan loads at most `maxEvents` rows.
 */

export const IMPACT_KIND = Object.freeze({
  PRIVILEGE: "privilege",
  ACCOUNT_STATE: "account_state",
  MONEY: "money",
  CONTENT_REMOVAL: "content_removal",
  IDENTITY: "identity",
  DATA_EXPORT: "data_export",
});

/** Audit-ledger action -> kind. Unlisted actions are never evaluated. */
export const HIGH_IMPACT_LEDGER_ACTIONS = Object.freeze({
  "user.role_changed": IMPACT_KIND.PRIVILEGE,
  "user.suspend": IMPACT_KIND.ACCOUNT_STATE,
  "user.reactivate": IMPACT_KIND.ACCOUNT_STATE,
  "refund.approved": IMPACT_KIND.MONEY,
  "refund.settled": IMPACT_KIND.MONEY,
  "material.catalog_access_revoked": IMPACT_KIND.CONTENT_REMOVAL,
  "identity.linked": IMPACT_KIND.IDENTITY,
  "identity.unlinked": IMPACT_KIND.IDENTITY,
  "learner_data.export": IMPACT_KIND.DATA_EXPORT,
});

export const ANOMALY_TYPES = Object.freeze({
  BURST: "burst",
  REPEATED_DENIALS: "repeated_denials",
  SELF_ESCALATION: "self_escalation",
  IDENTITY_THEN_MONEY: "identity_then_money",
});

export const DEFAULT_ANOMALY_THRESHOLDS = Object.freeze({
  lookbackMs: 3_600_000,
  windowMs: 600_000,
  burstCount: 5,
  denialCount: 3,
  chainWindowMs: 900_000,
  maxEvents: 5000,
});

const SEVERITY_RANK = { critical: 0, high: 1 };
const MAX_EVENT_IDS = 10;
const FAILED_OUTCOMES = new Set(["denied", "failed"]);

function toMs(value) {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Keeps only well-formed, in-range, known high-impact events; never mutates the input. */
function normalizeEvents(events, nowMs, { lookbackMs, maxEvents }) {
  const kept = [];
  for (const raw of Array.isArray(events) ? events : []) {
    const kind = HIGH_IMPACT_LEDGER_ACTIONS[raw?.action];
    const at = toMs(raw?.at ?? raw?.createdAt);
    if (!kind || at === null || !raw.actor || at > nowMs || at < nowMs - lookbackMs) continue;
    kept.push({
      id: String(raw.id ?? raw._id ?? ""),
      actor: String(raw.actor),
      kind,
      at,
      failed: FAILED_OUTCOMES.has(raw.outcome),
      targetId: raw.target?.id === undefined ? null : String(raw.target.id),
    });
  }
  // Newest `maxEvents` win, so a flood of old rows can never hide a recent burst.
  return kept.length > maxEvents ? kept.sort((a, b) => b.at - a.at).slice(0, maxEvents) : kept;
}

const signal = (type, severity, actor, items) =>
  Object.freeze({
    type,
    severity,
    actor,
    count: items.length,
    firstAt: new Date(items[0].at).toISOString(),
    lastAt: new Date(items.at(-1).at).toISOString(),
    eventIds: Object.freeze(items.slice(0, MAX_EVENT_IDS).map((e) => e.id).filter(Boolean)),
  });

/** Largest set of `sorted` (by time) that fits in one `windowMs` span: two pointers, O(n). */
function densestWindow(sorted, windowMs) {
  let best = [0, 0];
  let start = 0;
  for (let end = 0; end < sorted.length; end += 1) {
    while (sorted[end].at - sorted[start].at > windowMs) start += 1;
    if (end - start > best[1] - best[0]) best = [start, end];
  }
  return sorted.slice(best[0], best[1] + 1);
}

function analyzeActor(actor, events, config) {
  const signals = [];
  const sorted = [...events].sort((a, b) => a.at - b.at);

  const attempts = densestWindow(sorted.filter((e) => !e.failed), config.windowMs);
  if (attempts.length > config.burstCount) {
    signals.push(signal(ANOMALY_TYPES.BURST, attempts.length >= 2 * config.burstCount ? "critical" : "high", actor, attempts));
  }

  const denials = densestWindow(sorted.filter((e) => e.failed), config.windowMs);
  if (denials.length >= config.denialCount) signals.push(signal(ANOMALY_TYPES.REPEATED_DENIALS, "high", actor, denials));

  const selfEscalations = sorted.filter((e) => !e.failed && e.kind === IMPACT_KIND.PRIVILEGE && e.targetId === actor);
  if (selfEscalations.length) signals.push(signal(ANOMALY_TYPES.SELF_ESCALATION, "critical", actor, selfEscalations));

  let identityChange = null;
  let chain = null;
  for (const event of sorted) {
    if (event.failed) continue;
    if (event.kind === IMPACT_KIND.IDENTITY) identityChange = event;
    else if (identityChange && (event.kind === IMPACT_KIND.MONEY || event.kind === IMPACT_KIND.DATA_EXPORT) && event.at - identityChange.at <= config.chainWindowMs) {
      chain = [identityChange, event];
    }
  }
  if (chain) signals.push(signal(ANOMALY_TYPES.IDENTITY_THEN_MONEY, "critical", actor, chain));

  return signals;
}

/**
 * Pure detector. Deterministic: signals are ordered by severity, type, then actor.
 * @param {object[]} events  `{ id, actor, action, at|createdAt, outcome?, target? }`
 */
export function detectHighImpactAnomalies(events, { thresholds = {}, now = new Date() } = {}) {
  const config = { ...DEFAULT_ANOMALY_THRESHOLDS, ...thresholds };
  const nowMs = toMs(now);
  if (nowMs === null) throw new TypeError("now must be a valid date");

  const byActor = new Map();
  for (const event of normalizeEvents(events, nowMs, config)) {
    if (!byActor.has(event.actor)) byActor.set(event.actor, []);
    byActor.get(event.actor).push(event);
  }

  const signals = [];
  for (const [actor, actorEvents] of byActor) signals.push(...analyzeActor(actor, actorEvents, config));
  return signals.sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.type.localeCompare(b.type) || a.actor.localeCompare(b.actor),
  );
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Scan service: loads recent events with bounded retry, detects, and delivers
 * each new signal to `onAnomaly` exactly once per (type, actor, lastAt). A
 * signal whose delivery fails is not marked delivered, so the next scan retries it.
 *
 * @param {object} deps
 * @param {(query: {since: Date, limit: number}) => Promise<object[]>} deps.loadEvents
 * @param {(signal: object) => Promise<void>} [deps.onAnomaly]
 */
export function createHighImpactAnomalyMonitor({
  loadEvents,
  onAnomaly = async () => {},
  thresholds = {},
  maxAttempts = 3,
  retryDelayMs = 50,
  maxDelivered = 5000,
  sleep = defaultSleep,
  now = () => new Date(),
} = {}) {
  if (typeof loadEvents !== "function") throw new TypeError("loadEvents must be a function");
  const config = { ...DEFAULT_ANOMALY_THRESHOLDS, ...thresholds };
  const delivered = new Set();

  async function load(at) {
    const query = { since: new Date(at.getTime() - config.lookbackMs), limit: config.maxEvents };
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await loadEvents(query);
      } catch (error) {
        if (error?.retryable === false || attempt >= maxAttempts) throw error;
        await sleep(retryDelayMs * 2 ** (attempt - 1));
      }
    }
  }

  return {
    /** @returns {Promise<{signals: object[], undelivered: number}>} */
    async scan({ actor } = {}) {
      assertRiskScoringAuthorized(actor);
      const at = now();
      const signals = detectHighImpactAnomalies(await load(at), { thresholds: config, now: at });

      let undelivered = 0;
      for (const found of signals) {
        const key = `${found.type}|${found.actor}|${found.lastAt}`;
        if (delivered.has(key)) continue;
        try {
          await onAnomaly(found);
          if (delivered.size >= maxDelivered) delivered.delete(delivered.values().next().value);
          delivered.add(key);
        } catch {
          undelivered += 1;
        }
      }
      return { signals, undelivered };
    },
  };
}
