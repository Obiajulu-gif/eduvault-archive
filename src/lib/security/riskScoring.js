/**
 * Explainable risk scoring for suspicious high-impact actions (#1021).
 *
 * This module evaluates actions (purchases, withdrawals, bulk-exports, admin
 * mutations, etc.) against a set of configurable signal functions and produces
 * a scored, human-readable explanation of why an action is considered risky.
 *
 * Design goals:
 *  - Every score is a deterministic function of the context object supplied by
 *    the caller — no hidden global state beyond the registered signal set.
 *  - Each contributing signal is recorded individually so the explanation can
 *    surface exactly which signals fired, their individual weight contribution,
 *    and the rationale a human reviewer would read.
 *  - The scorer is pure and synchronous; async context enrichment (DB lookups,
 *    IP reputation, etc.) happens in the adapter layer before calling `score`.
 *  - Integration with the existing audit ledger and telemetry is explicit:
 *    callers decide whether to persist and/or gate, keeping this module free of
 *    I/O coupling.
 *
 * Typical usage:
 *
 *   import { createRiskScorer, HIGH_IMPACT_ACTIONS, RISK_LEVELS } from "@/lib/security/riskScoring";
 *
 *   const scorer = createRiskScorer();
 *
 *   const result = scorer.score(HIGH_IMPACT_ACTIONS.PURCHASE_HIGH_VALUE, {
 *     amountUsd: 480,
 *     actorAccountAgeDays: 1,
 *     actorPreviousPurchases: 0,
 *     newDevice: true,
 *   });
 *
 *   if (result.level === RISK_LEVELS.HIGH) {
 *     // gate, flag for review, or step-up auth
 *   }
 */

import crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Authorization and Error Classes
// ---------------------------------------------------------------------------

export class RiskScoringAuthorizationError extends Error {
  constructor(message = "Unauthorized risk scoring operation.") {
    super(message);
    this.name = "RiskScoringAuthorizationError";
    this.status = 403;
  }
}

export function assertRiskScoringAuthorized(actor) {
  if (!actor || (actor.role !== "admin" && actor.role !== "operator" && actor.role !== "service")) {
    throw new RiskScoringAuthorizationError("Only an admin, operator, or service identity may evaluate or configure risk scoring.");
  }
}


// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Stable identifiers for every high-impact action the scorer knows about.
 * Adding a new action here triggers a docs-only deploy; the signal registry
 * decides which signals apply to each action.
 */
export const HIGH_IMPACT_ACTIONS = Object.freeze({
  PURCHASE_HIGH_VALUE:    "purchase.high_value",
  PURCHASE_BULK:          "purchase.bulk",
  WALLET_WITHDRAWAL:      "wallet.withdrawal",
  MATERIAL_BULK_DELETE:   "material.bulk_delete",
  PROFILE_WALLET_CHANGE:  "profile.wallet_change",
  ADMIN_ROLE_GRANT:       "admin.role_grant",
  ADMIN_BULK_MUTATION:    "admin.bulk_mutation",
  CREATOR_MASS_PUBLISH:   "creator.mass_publish",
  REFUND_BULK:            "refund.bulk",
  DATA_EXPORT:            "data.export",
});

/**
 * Risk level thresholds.  Callers branch on these constants rather than
 * comparing raw numeric scores so a threshold change is a single-line edit.
 */
export const RISK_LEVELS = Object.freeze({
  LOW:      "low",      // score < 0.35
  MEDIUM:   "medium",   // 0.35 ≤ score < 0.65
  HIGH:     "high",     // 0.65 ≤ score < 0.85
  CRITICAL: "critical", // score ≥ 0.85
});

/** Default numeric bounds that map a [0,1] score to a risk level. */
export const DEFAULT_THRESHOLDS = Object.freeze({
  medium:   0.35,
  high:     0.65,
  critical: 0.85,
});

/**
 * Recommended gate behaviours by level.  The caller enforces these; the scorer
 * only recommends.
 */
export const GATE_ACTIONS = Object.freeze({
  [RISK_LEVELS.LOW]:      "allow",
  [RISK_LEVELS.MEDIUM]:   "flag",      // log + soft-flag for async review
  [RISK_LEVELS.HIGH]:     "step_up",   // require additional verification
  [RISK_LEVELS.CRITICAL]: "block",     // reject the action outright
});

// SEP-23 StrKey specification (RFC 4648 Base32 + version byte + CRC16-XModem LE)
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = Object.freeze(
  Object.fromEntries([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]))
);
const STRKEY_SPECS = Object.freeze({
  G: { versionByte: 6 << 3, expectedChars: 56, expectedBytes: 35 },  // Ed25519 public key (0x30)
  C: { versionByte: 2 << 3, expectedChars: 56, expectedBytes: 35 },  // Soroban contract ID (0x10)
  M: { versionByte: 12 << 3, expectedChars: 69, expectedBytes: 43 }, // Muxed account (0x60)
});

function crc16XModem(bytes, length) {
  let crc = 0x0000;
  for (let i = 0; i < length; i++) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/**
 * Cryptographically validates a Stellar SEP-23 StrKey (Base32 alphabet, exact
 * length, zero-padded trailing bits, version byte, and CRC16-XModem checksum).
 * Time: O(1) (fixed 56 or 69 chars), Space: O(1) (<= 43 bytes).
 *
 * @param {string} address
 * @param {string[]} [allowedTypes=['G', 'M', 'C']]
 * @returns {boolean}
 */
export function isValidStellarStrKey(address, allowedTypes = ["G", "M", "C"]) {
  if (typeof address !== "string") return false;
  const trimmed = address.trim();
  if (trimmed.length === 0) return false;

  const prefix = trimmed[0];
  if (!allowedTypes.includes(prefix)) return false;
  const spec = STRKEY_SPECS[prefix];
  if (!spec || trimmed.length !== spec.expectedChars) return false;

  const bytes = new Uint8Array(spec.expectedBytes);
  let bitBuffer = 0;
  let bitsInBuffer = 0;
  let byteIndex = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const val = BASE32_LOOKUP[trimmed[i]];
    if (val === undefined) return false;
    bitBuffer = (bitBuffer << 5) | val;
    bitsInBuffer += 5;
    if (bitsInBuffer >= 8) {
      bitsInBuffer -= 8;
      if (byteIndex >= spec.expectedBytes) return false;
      bytes[byteIndex++] = (bitBuffer >>> bitsInBuffer) & 0xff;
      bitBuffer &= (1 << bitsInBuffer) - 1;
    }
  }

  // RFC 4648 / SEP-23: unused trailing bits must be zero
  if (byteIndex !== spec.expectedBytes || bitBuffer !== 0) return false;
  if (bytes[0] !== spec.versionByte) return false;

  const payloadEnd = spec.expectedBytes - 2;
  const expectedCrc = crc16XModem(bytes, payloadEnd);
  const actualCrc = bytes[payloadEnd] | (bytes[payloadEnd + 1] << 8);
  return expectedCrc === actualCrc;
}

/**
 * Optional Stellar-domain explainable risk signals aligned with Stellar
 * Developer Docs (SEP-23 StrKey, issuer auth flags, trustlines, sequence replays).
 * Compose via `createRiskScorer({ extraSignals: STELLAR_RISK_SIGNALS })`.
 */
export const STELLAR_RISK_SIGNALS = Object.freeze([
  {
    id: "stellar_invalid_strkey",
    weight: 0.30,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.PURCHASE_HIGH_VALUE,
      HIGH_IMPACT_ACTIONS.WALLET_WITHDRAWAL,
      HIGH_IMPACT_ACTIONS.PROFILE_WALLET_CHANGE,
    ]),
    evaluate(ctx) {
      if (ctx.stellarAddress == null || ctx.stellarAddress === "") return 0;
      return isValidStellarStrKey(ctx.stellarAddress) ? 0 : 1.0;
    },
    explain(_ctx, contribution) {
      return `Supplied Stellar address failed SEP-23 StrKey validation (G/M/C prefix) (contributed ${fmt(contribution)}).`;
    },
  },
  {
    id: "stellar_issuer_control_flags",
    weight: 0.20,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.PURCHASE_HIGH_VALUE,
      HIGH_IMPACT_ACTIONS.PURCHASE_BULK,
      HIGH_IMPACT_ACTIONS.WALLET_WITHDRAWAL,
    ]),
    evaluate(ctx) {
      const flags = ctx.stellarIssuerFlags;
      if (!flags || typeof flags !== "object") return 0;
      if (flags.auth_clawback_enabled === true) return 1.0;
      if (flags.auth_required === true && ctx.trustlineAuthorized === false) return 0.85;
      if (flags.auth_revocable === true) return 0.50;
      return 0;
    },
    explain(ctx, contribution) {
      const flags = ctx.stellarIssuerFlags || {};
      const active = [];
      if (flags.auth_clawback_enabled) active.push("auth_clawback_enabled");
      if (flags.auth_revocable) active.push("auth_revocable");
      if (flags.auth_required && ctx.trustlineAuthorized === false) active.push("auth_required(unauthorized)");
      return `Stellar asset issuer flags [${active.join(", ") || "restricted"}] introduce settlement/freeze risk (contributed ${fmt(contribution)}).`;
    },
  },
  {
    id: "stellar_trustline_missing",
    weight: 0.20,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.PURCHASE_HIGH_VALUE,
      HIGH_IMPACT_ACTIONS.WALLET_WITHDRAWAL,
    ]),
    evaluate(ctx) {
      const asset = String(ctx.assetCode || "XLM").toUpperCase();
      if (asset !== "XLM" && ctx.hasTrustline === false) return 1.0;
      return 0;
    },
    explain(ctx, contribution) {
      return `Target Stellar account lacks a trustline for non-native asset "${ctx.assetCode}" (contributed ${fmt(contribution)}).`;
    },
  },
  {
    id: "stellar_tx_replay_anomaly",
    weight: 0.25,
    actions: null,
    evaluate(ctx) {
      if (ctx.stellarSequenceMismatch === true) return 1.0;
      const failedCount = Number(ctx.recentFailedStellarTxCount ?? 0);
      if (failedCount >= 5) return 1.0;
      if (failedCount >= 3) return 0.6;
      return 0;
    },
    explain(ctx, contribution) {
      if (ctx.stellarSequenceMismatch) {
        return `Stellar account sequence number mismatch indicates potential transaction replay (contributed ${fmt(contribution)}).`;
      }
      return `Account experienced ${ctx.recentFailedStellarTxCount ?? 0} failed Stellar transaction(s) recently (contributed ${fmt(contribution)}).`;
    },
  },
]);

// ---------------------------------------------------------------------------
// Built-in signals
// ---------------------------------------------------------------------------

/**
 * Each signal is a plain object:
 *
 *   id          – stable identifier (never rename without a migration note)
 *   weight      – maximum contribution to the [0,1] score (all weights must
 *                 sum to ≤ 1.0 within any evaluated action; the scorer
 *                 normalises if they exceed it)
 *   actions     – Set of HIGH_IMPACT_ACTIONS this signal applies to, or null
 *                 for "applies to all"
 *   evaluate(ctx) → number in [0,1]   (1 = full weight triggered)
 *   explain(ctx, contribution) → string  (human-readable rationale)
 */

const BUILT_IN_SIGNALS = [
  // --- Account age ----------------------------------------------------------
  {
    id: "new_account",
    weight: 0.20,
    actions: null, // applies to all
    evaluate(ctx) {
      const days = Number(ctx.actorAccountAgeDays ?? ctx.accountAgeDays ?? Infinity);
      if (days <= 1)  return 1.0;
      if (days <= 7)  return 0.7;
      if (days <= 30) return 0.3;
      return 0;
    },
    explain(ctx, contribution) {
      const days = Number(ctx.actorAccountAgeDays ?? ctx.accountAgeDays ?? "unknown");
      return `Account is ${days === Infinity ? "unknown age" : `${days} day(s) old`} — new accounts carry elevated risk (contributed ${fmt(contribution)}).`;
    },
  },

  // --- High transaction value -----------------------------------------------
  {
    id: "high_value_transaction",
    weight: 0.25,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.PURCHASE_HIGH_VALUE,
      HIGH_IMPACT_ACTIONS.WALLET_WITHDRAWAL,
      HIGH_IMPACT_ACTIONS.PURCHASE_BULK,
    ]),
    evaluate(ctx) {
      const amount = Number(ctx.amountUsd ?? ctx.amount ?? 0);
      if (amount >= 1000) return 1.0;
      if (amount >= 500)  return 0.80;
      if (amount >= 200)  return 0.50;
      if (amount >= 100)  return 0.25;
      return 0;
    },
    explain(ctx, contribution) {
      const amount = ctx.amountUsd ?? ctx.amount ?? 0;
      return `Transaction value of $${Number(amount).toFixed(2)} exceeds normal thresholds (contributed ${fmt(contribution)}).`;
    },
  },

  // --- No prior purchases (first-time buyer doing high-value action) ---------
  {
    id: "no_purchase_history",
    weight: 0.15,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.PURCHASE_HIGH_VALUE,
      HIGH_IMPACT_ACTIONS.PURCHASE_BULK,
      HIGH_IMPACT_ACTIONS.WALLET_WITHDRAWAL,
    ]),
    evaluate(ctx) {
      const prior = Number(ctx.actorPreviousPurchases ?? ctx.previousPurchases ?? 0);
      return prior === 0 ? 1.0 : prior < 3 ? 0.4 : 0;
    },
    explain(ctx, contribution) {
      const prior = ctx.actorPreviousPurchases ?? ctx.previousPurchases ?? 0;
      return `Actor has ${prior} prior purchase(s) — limited history increases risk for high-value actions (contributed ${fmt(contribution)}).`;
    },
  },

  // --- New / unrecognised device --------------------------------------------
  {
    id: "new_device",
    weight: 0.15,
    actions: null,
    evaluate(ctx) {
      if (ctx.newDevice === true)       return 1.0;
      if (ctx.deviceSeenCount === 0)    return 1.0;
      if (ctx.deviceSeenCount === 1)    return 0.5;
      return 0;
    },
    explain(ctx, contribution) {
      return `Action originates from a new or unrecognised device (contributed ${fmt(contribution)}).`;
    },
  },

  // --- Velocity: many actions in a short window ----------------------------
  {
    id: "high_velocity",
    weight: 0.20,
    actions: null,
    evaluate(ctx) {
      const count = Number(ctx.actorActionCountLastHour ?? ctx.recentActionCount ?? 0);
      if (count >= 20) return 1.0;
      if (count >= 10) return 0.6;
      if (count >= 5)  return 0.25;
      return 0;
    },
    explain(ctx, contribution) {
      const count = ctx.actorActionCountLastHour ?? ctx.recentActionCount ?? 0;
      return `Actor performed ${count} action(s) in the last hour — elevated velocity is a suspicious indicator (contributed ${fmt(contribution)}).`;
    },
  },

  // --- Geographic / IP anomaly ---------------------------------------------
  {
    id: "geo_anomaly",
    weight: 0.15,
    actions: null,
    evaluate(ctx) {
      if (ctx.geoAnomaly === true)           return 1.0;
      if (ctx.countryChangedSinceLastLogin)  return 0.8;
      if (ctx.vpnDetected === true)          return 0.4;
      return 0;
    },
    explain(ctx, contribution) {
      const reasons = [];
      if (ctx.geoAnomaly)                 reasons.push("geographic anomaly detected");
      if (ctx.countryChangedSinceLastLogin) reasons.push("country changed since last login");
      if (ctx.vpnDetected)                reasons.push("VPN detected");
      return `IP/geo risk: ${reasons.length ? reasons.join(", ") : "anomaly"} (contributed ${fmt(contribution)}).`;
    },
  },

  // --- Privileged / admin actions ------------------------------------------
  {
    id: "privileged_action",
    weight: 0.45,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.ADMIN_ROLE_GRANT,
      HIGH_IMPACT_ACTIONS.ADMIN_BULK_MUTATION,
      HIGH_IMPACT_ACTIONS.MATERIAL_BULK_DELETE,
      HIGH_IMPACT_ACTIONS.CREATOR_MASS_PUBLISH,
      HIGH_IMPACT_ACTIONS.REFUND_BULK,
      HIGH_IMPACT_ACTIONS.DATA_EXPORT,
    ]),
    evaluate(ctx) {
      // Base risk for any privileged action; boosted by scope
      const itemCount = Number(ctx.itemCount ?? ctx.affectedCount ?? 1);
      if (itemCount >= 50) return 1.0;
      if (itemCount >= 20)  return 0.85;
      if (itemCount >= 5)   return 0.50;
      return 0.30; // baseline: the action itself is inherently elevated
    },
    explain(ctx, contribution) {
      const count = ctx.itemCount ?? ctx.affectedCount ?? 1;
      return `Privileged action affecting ${count} item(s) — administrative and bulk mutations carry intrinsic risk (contributed ${fmt(contribution)}).`;
    },
  },

  // --- Wallet address changed recently -------------------------------------
  {
    id: "wallet_recently_changed",
    weight: 0.15,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.WALLET_WITHDRAWAL,
      HIGH_IMPACT_ACTIONS.PURCHASE_HIGH_VALUE,
      HIGH_IMPACT_ACTIONS.PROFILE_WALLET_CHANGE,
    ]),
    evaluate(ctx) {
      const changedHrsAgo = Number(ctx.walletChangedHoursAgo ?? ctx.walletAgeHours ?? Infinity);
      if (changedHrsAgo <= 1)  return 1.0;
      if (changedHrsAgo <= 24) return 0.6;
      if (changedHrsAgo <= 72) return 0.25;
      return 0;
    },
    explain(ctx, contribution) {
      const hrs = ctx.walletChangedHoursAgo ?? ctx.walletAgeHours;
      return `Wallet address changed ${hrs != null ? `${hrs} hour(s)` : "recently"} before this action — a common indicator of account takeover (contributed ${fmt(contribution)}).`;
    },
  },

  // --- Session freshness ---------------------------------------------------
  {
    id: "old_session",
    weight: 0.10,
    actions: new Set([
      HIGH_IMPACT_ACTIONS.WALLET_WITHDRAWAL,
      HIGH_IMPACT_ACTIONS.ADMIN_ROLE_GRANT,
      HIGH_IMPACT_ACTIONS.ADMIN_BULK_MUTATION,
    ]),
    evaluate(ctx) {
      const ageMin = Number(ctx.sessionAgeMinutes ?? 0);
      if (ageMin >= 240) return 0.6;  // session > 4 h
      if (ageMin >= 60)  return 0.25;
      return 0;
    },
    explain(ctx, contribution) {
      const min = ctx.sessionAgeMinutes ?? 0;
      return `Session is ${min} minute(s) old — stale sessions raise the risk of replay or hijack (contributed ${fmt(contribution)}).`;
    },
  },
];

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function fmt(n) {
  return `${(n * 100).toFixed(1)}%`;
}

/**
 * Resolve a numeric score → RISK_LEVELS string given a threshold map.
 */
function resolveLevel(score, thresholds) {
  if (score >= thresholds.critical) return RISK_LEVELS.CRITICAL;
  if (score >= thresholds.high)     return RISK_LEVELS.HIGH;
  if (score >= thresholds.medium)   return RISK_LEVELS.MEDIUM;
  return RISK_LEVELS.LOW;
}

/**
 * Clamp a value to [min, max].
 */
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function validateThresholds(thresholds) {
  const { medium, high, critical } = thresholds;
  if (
    !Number.isFinite(medium) ||
    !Number.isFinite(high) ||
    !Number.isFinite(critical) ||
    !(medium > 0 && medium < high && high < critical && critical <= 1)
  ) {
    throw new RangeError(
      `Invalid risk thresholds: expected 0 < medium (${medium}) < high (${high}) < critical (${critical}) <= 1`
    );
  }
}

/**
 * Linear-time Top-K selection by descending `contribution` (O(C) time, O(K) space).
 */
function selectTopContributors(contributors, k = 3) {
  const top = [];
  for (const c of contributors) {
    if (top.length < k) {
      top.push(c);
      top.sort((a, b) => b.contribution - a.contribution);
    } else if (c.contribution > top[k - 1].contribution) {
      top[k - 1] = c;
      top.sort((a, b) => b.contribution - a.contribution);
    }
  }
  return top;
}

/**
 * Computes counterfactual explanations in O(C) time and space:
 * identifies which individual fired signal(s), if mitigated to 0, would drop the
 * score below the current risk level threshold.
 */
function buildCounterfactuals(finalScore, level, contributors, thresholds) {
  if (level === RISK_LEVELS.LOW || contributors.length === 0) return [];

  const currentFloor =
    level === RISK_LEVELS.CRITICAL
      ? thresholds.critical
      : level === RISK_LEVELS.HIGH
        ? thresholds.high
        : thresholds.medium;

  const targetLevel =
    level === RISK_LEVELS.CRITICAL
      ? RISK_LEVELS.HIGH
      : level === RISK_LEVELS.HIGH
        ? RISK_LEVELS.MEDIUM
        : RISK_LEVELS.LOW;

  const neededDrop = finalScore - currentFloor;
  const counterfactuals = [];

  for (const c of contributors) {
    if (c.contribution > neededDrop && c.contribution > 0) {
      const projectedScore = clamp(finalScore - c.contribution, 0, 1);
      counterfactuals.push({
        signalId: c.signalId,
        scoreReduction: Number(c.contribution.toFixed(6)),
        projectedScore: Number(projectedScore.toFixed(6)),
        projectedLevel: resolveLevel(projectedScore, thresholds),
        targetLevel,
        summary: `Mitigating "${c.signalId}" reduces score by ${fmt(c.contribution)} to ${fmt(projectedScore)} (${resolveLevel(projectedScore, thresholds)}).`,
      });
    }
  }

  return counterfactuals;
}

// ---------------------------------------------------------------------------
// Scorer factory
// ---------------------------------------------------------------------------

/**
 * Create a stateless risk scorer.
 *
 * Pre-indexes signals and normalization factors per action at construction time
 * so every `score()` invocation runs in O(1) lookup + O(S_a) signal evaluation.
 *
 * @param {object} [options]
 * @param {typeof DEFAULT_THRESHOLDS} [options.thresholds] - Override level boundaries.
 * @param {Array}   [options.extraSignals] - Additional custom signal objects.
 * @param {boolean} [options.failClosedOnSignalError=false] - When true, failing signals apply a conservative penalty instead of 0.
 *
 * @returns {{ score, listSignals, policyVersion }}
 */
export function createRiskScorer(options = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) };
  validateThresholds(thresholds);
  const failClosedOnSignalError = options.failClosedOnSignalError === true;
  const signals = [...BUILT_IN_SIGNALS, ...(options.extraSignals || [])];

  // Validate signals and enforce unique IDs at construction time (O(S) time & space).
  const seenIds = new Set();
  for (const sig of signals) {
    if (typeof sig.id !== "string" || !sig.id) throw new Error(`Signal missing id: ${JSON.stringify(sig)}`);
    if (seenIds.has(sig.id)) throw new Error(`Duplicate signal id: ${sig.id}`);
    seenIds.add(sig.id);
    if (typeof sig.weight !== "number" || !Number.isFinite(sig.weight) || sig.weight <= 0) {
      throw new Error(`Signal ${sig.id} has invalid weight`);
    }
    if (typeof sig.evaluate !== "function") throw new Error(`Signal ${sig.id} missing evaluate()`);
    if (typeof sig.explain !== "function") throw new Error(`Signal ${sig.id} missing explain()`);
  }

  // Pre-index applicable signals + normalization factor per action for O(1) lookup.
  const actionIndex = new Map();
  const globalSignals = [];
  const allKnownActions = new Set(Object.values(HIGH_IMPACT_ACTIONS));

  for (const sig of signals) {
    if (sig.actions === null || sig.actions === undefined) {
      globalSignals.push(sig);
    } else {
      for (const act of sig.actions) {
        allKnownActions.add(act);
      }
    }
  }

  function buildActionEntry(list) {
    const totalWeight = list.reduce((sum, sig) => sum + sig.weight, 0);
    const normFactor = totalWeight > 1.0 ? 1.0 / totalWeight : 1.0;
    return { applicableSignals: list, normFactor };
  }

  const globalEntry = buildActionEntry(globalSignals);
  for (const act of allKnownActions) {
    const applicable = signals.filter((sig) => sig.actions === null || sig.actions === undefined || sig.actions.has(act));
    actionIndex.set(act, buildActionEntry(applicable));
  }

  /**
   * A stable fingerprint of the current policy (signals + thresholds).
   * Stored alongside persisted risk decisions so a future audit can tell
   * whether the scoring logic has changed.
   */
  const policyVersion = crypto
    .createHash("sha1")
    .update(
      JSON.stringify({
        signals: signals.map((s) => ({ id: s.id, weight: s.weight })),
        thresholds,
      })
    )
    .digest("hex")
    .slice(0, 12);

  /**
   * Score a single high-impact action in O(S_a) time and O(S_a) space.
   *
   * @param {string} action - One of HIGH_IMPACT_ACTIONS values.
   * @param {object} ctx    - Arbitrary context object (enriched by caller).
   * @param {object} [options]
   *
   * @returns {RiskScoreResult}
   */
  function score(action, ctx = {}, scoreOptions = {}) {
    if (scoreOptions && scoreOptions.actor) {
      assertRiskScoringAuthorized(scoreOptions.actor);
    }
    if (typeof action !== "string" || !action) {
      throw new TypeError("action must be a non-empty string");
    }
    if (typeof ctx !== "object" || ctx === null || Array.isArray(ctx)) {
      throw new TypeError("ctx must be an object");
    }

    const { applicableSignals, normFactor } = actionIndex.get(action) ?? globalEntry;

    const contributors = [];
    const failedSignals = [];
    let rawScore = 0;

    for (const sig of applicableSignals) {
      let raw = 0;
      try {
        const evaluated = sig.evaluate(ctx);
        if (typeof evaluated !== "number" || !Number.isFinite(evaluated)) {
          throw new Error(`Signal returned non-finite value (${String(evaluated)})`);
        }
        raw = clamp(evaluated, 0, 1);
      } catch (err) {
        failedSignals.push(sig.id);
        const failPenalty = failClosedOnSignalError ? sig.weight * normFactor : 0;
        rawScore += failPenalty;
        contributors.push({
          signalId:     sig.id,
          weight:       sig.weight,
          maxContribution: sig.weight * normFactor,
          rawValue:     failClosedOnSignalError ? 1 : 0,
          contribution: failPenalty,
          shareOfScore: 0,
          error:        err?.message || "evaluation_failed",
          rationale:    `Signal "${sig.id}" evaluation failed: ${err?.message || "error"}`,
        });
        continue;
      }
      if (raw === 0) continue; // signal did not fire

      const maxContribution = sig.weight * normFactor;
      const contribution = raw * maxContribution;
      rawScore += contribution;

      let rationale;
      try {
        rationale = String(sig.explain(ctx, contribution));
      } catch (explainErr) {
        rationale = `Signal "${sig.id}" fired (contributed ${fmt(contribution)}; explanation fallback: ${explainErr?.message || "error"}).`;
      }

      contributors.push({
        signalId:     sig.id,
        weight:       sig.weight,
        maxContribution,
        rawValue:     raw,
        contribution,
        shareOfScore: 0,
        rationale,
      });
    }

    const finalScore = clamp(rawScore, 0, 1);

    // Populate normalized attribution shares in O(C)
    if (finalScore > 0) {
      for (const c of contributors) {
        c.shareOfScore = Number((c.contribution / finalScore).toFixed(4));
      }
    }

    const level = resolveLevel(finalScore, thresholds);
    const retryCount = Number(ctx.retryCount ?? ctx.attemptCount ?? ctx.attempt ?? 0);
    const retryable = level !== RISK_LEVELS.CRITICAL;
    const degraded = failedSignals.length > 0;
    const counterfactuals = buildCounterfactuals(finalScore, level, contributors, thresholds);

    const decisionId = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          policyVersion,
          action,
          score: finalScore.toFixed(6),
          signals: contributors.map((c) => `${c.signalId}:${c.contribution.toFixed(6)}`),
        })
      )
      .digest("hex")
      .slice(0, 16);

    return {
      decisionId,
      action,
      score:          finalScore,
      level,
      gate:           GATE_ACTIONS[level],
      retryable,
      retryCount,
      degraded,
      failedSignals,
      contributors,
      counterfactuals,
      /** Plain-English summary of the top signals for human reviewers. */
      explanation:    buildExplanation(action, finalScore, level, contributors),
      policyVersion,
      evaluatedAt:    new Date().toISOString(),
    };
  }

  /**
   * List all registered signals (useful for documentation and admin UI).
   */
  function listSignals() {
    return signals.map((sig) => ({
      id:      sig.id,
      weight:  sig.weight,
      actions: sig.actions ? [...sig.actions] : null,
    }));
  }

  return Object.freeze({ score, listSignals, policyVersion });
}

// ---------------------------------------------------------------------------
// Explanation builder
// ---------------------------------------------------------------------------

function buildExplanation(action, score, level, contributors) {
  if (contributors.length === 0) {
    return `No risk signals fired for action "${action}". Score: ${fmt(score)} (${level}).`;
  }

  // O(C) top-3 selection instead of O(C log C) full sort
  const top = selectTopContributors(contributors, 3);

  const lines = [
    `Action "${action}" received a risk score of ${fmt(score)} — classified as ${level.toUpperCase()}.`,
    `Top contributing signals:`,
    ...top.map((c, i) => `  ${i + 1}. [${c.signalId}] ${c.rationale}`),
  ];

  if (contributors.length > 3) {
    lines.push(`  … and ${contributors.length - 3} additional signal(s).`);
  }

  return lines.join("\n");
}

/**
 * Evaluates an action with bounded retry over async context enrichment
 * (e.g., Horizon/MongoDB lookups). Enforces actor authorization up-front and
 * stops immediately on non-retryable errors.
 */
export async function evaluateRiskWithRetry({
  scorer = defaultRiskScorer,
  action,
  enrichContext,
  actor = null,
  maxRetries = 3,
  retryDelayMs = 20,
} = {}) {
  if (actor) {
    assertRiskScoringAuthorized(actor);
  }
  if (typeof enrichContext !== "function") {
    throw new TypeError("enrichContext must be a function");
  }

  const limit = Math.max(1, Number(maxRetries) || 1);
  let lastError = null;

  for (let attempt = 1; attempt <= limit; attempt++) {
    try {
      const ctx = await enrichContext(attempt);
      return scorer.score(action, { ...ctx, retryCount: attempt - 1 }, actor ? { actor } : {});
    } catch (err) {
      if (err instanceof RiskScoringAuthorizationError || err?.retryable === false) {
        throw err;
      }
      lastError = err;
      if (attempt < limit && retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs * Math.pow(2, attempt - 1)));
      }
    }
  }

  throw lastError;
}

/**
 * Authorized versioned risk policy manager supporting O(1) deterministic rollback
 * to any prior policyVersion (Issue #1270).
 */
export function createRiskPolicyManager(initialOptions = {}) {
  const history = new Map();
  let active = createRiskScorer(initialOptions);
  history.set(active.policyVersion, active);

  return Object.freeze({
    getActive() {
      return active;
    },
    listVersions() {
      return [...history.keys()];
    },
    updatePolicy(nextOptions, actor) {
      assertRiskScoringAuthorized(actor);
      const next = createRiskScorer(nextOptions);
      history.set(next.policyVersion, next);
      active = next;
      return active;
    },
    rollbackTo(targetVersion, actor) {
      assertRiskScoringAuthorized(actor);
      const previous = history.get(targetVersion);
      if (!previous) {
        throw new Error(`Unknown risk policy version "${targetVersion}"`);
      }
      active = previous;
      return active;
    },
  });
}

// ---------------------------------------------------------------------------
// Default singleton (convenience export)
// ---------------------------------------------------------------------------

export const defaultRiskScorer = createRiskScorer();

/**
 * Convenience wrapper — scores an action and returns the full result.
 * Uses the module-level default scorer.
 *
 * @param {string} action
 * @param {object} ctx
 * @returns {RiskScoreResult}
 */
export function scoreAction(action, ctx = {}, options = {}) {
  return defaultRiskScorer.score(action, ctx, options);
}

/**
 * @typedef {Object} RiskScoreResult
 * @property {string} action        - The action that was scored.
 * @property {number} score         - Final aggregated score in [0, 1].
 * @property {string} level         - One of RISK_LEVELS.
 * @property {string} gate          - Recommended gate action.
 * @property {Array}  contributors  - Signals that fired with individual
 *   contributions and rationale.
 * @property {string} explanation   - Human-readable explanation for reviewers.
 * @property {string} policyVersion - Fingerprint of scoring policy used.
 * @property {string} evaluatedAt   - ISO timestamp.
 */
