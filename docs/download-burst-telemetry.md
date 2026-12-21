# Download burst telemetry (#1214)

Rate-limit *telemetry* for suspicious download bursts: who is hammering the
download path, against what, and how badly, plus a bounded, opt-in way to act
on it.

Issue: [#1214](https://github.com/Obiajulu-gif/eduvault-archive/issues/1214)

## Why

Before this change, download traffic had two unrelated guards:

| Path | Guard | What it told us |
| --- | --- | --- |
| `GET /api/materials/download/[id]` | `withApiHardening` generic sliding window (60/min per client key) | one `rate_limit_blocked` audit line, no burst size, no subject identity, no material dimension |
| `GET /api/download` (capability issuance) | only the per-capability byte quota | nothing about request rate at all |
| `POST /api/download` (capability verification) | none | nothing |

Neither produces a signal an operator or dashboard can alert on, and a 429 from
the hardening layer is invisible except in the audit log. Scraping a
marketplace looks exactly like normal traffic until CloudFront bills arrive.

## What this adds

`src/lib/downloads/downloadBurstTelemetry.js`, a process-local sliding-window
tracker with three counted dimensions and five emitted signals.

Dimensions (each counted independently, per window):

- `actor`: the authenticated wallet/account, SHA-256 hashed.
- `ip`: the client address from the same trust order as `lib/api/clientKey`,
  SHA-256 hashed. Deliberately given a higher ceiling than a single account
  because campus and carrier NAT legitimately share one egress address.
- `material`: the target material id (public, non-personal), used for the
  per-actor distinct-material fan-out count that separates "one user
  downloading a lecture set" from "one client enumerating the catalogue".

Signals:

| Signal | Fires when |
| --- | --- |
| `DOWNLOAD_BURST_ACTOR` | one account crosses the actor thresholds |
| `DOWNLOAD_BURST_IP` | one client address crosses the ip thresholds |
| `DOWNLOAD_BURST_MATERIAL_FANOUT` | one account touches many distinct materials in the window |
| `DOWNLOAD_DENIAL_STREAK` | one subject accumulates consecutive authorization denials |
| `DOWNLOAD_RATE_LIMIT_BLOCKED` | the generic hardening limiter has 429'd the same subject repeatedly |

Levels are ordered `normal < elevated < suspicious < blocked`. A decision
carries the highest level any dimension reached, the per-dimension counts, the
active thresholds, and `X-RateLimit-*` / `Retry-After` values.

## Rollout: `DOWNLOAD_BURST_TELEMETRY_MODE`

| Mode | Behaviour |
| --- | --- |
| `shadow` (**default**) | count + emit only. Response bodies, status codes and success paths are byte-identical to before; a shadow response only adds `X-Download-Burst-Mode: shadow` and, once thresholds are crossed, `X-Download-Burst-Level`. |
| `enforce` | same, plus `429` with `Retry-After` and a `DOWNLOAD_RATE_LIMIT_EXCEEDED` body once a dimension reaches `blocked`. |
| `off` | complete no-op: no windows allocated, no signals, no headers. This is the rollback switch. |

Unknown or misspelled values fall back to `shadow` (`parseDownloadBurstMode`),
so a typo in an env var can never silently start blocking paying customers.

Suggested sequence: ship in `shadow`, watch
`GET /api/admin/download-bursts` for a week, tune thresholds, then flip to
`enforce` for the download routes only.

## Enforcement point and ordering

`GET /api/download` evaluates **after** cookie auth and material-id
normalisation but **before** the material lookup, entitlement check and
capability issuance. A runaway client is counted (and in `enforce` mode
stopped) before it can burn DB and entitlement work, and an unauthenticated
request is never counted (it has no trustworthy subject).

`POST /api/download` (capability verification) evaluates before token
verification. One logical download is therefore **two** attempts (issuance +
verify); all default thresholds are sized with that in mind (a full 50-material
export is 100 requests, still under the 120/min actor block).

## Investigating

```
GET /api/admin/download-bursts?sinceMs=3600000&limit=50
GET /api/admin/download-bursts?signal=DOWNLOAD_BURST_MATERIAL_FANOUT
GET /api/admin/download-bursts?actor=0xabc...      # hashed inside the controller
GET /api/admin/download-bursts?materialId=<id>
```

Requires `operations:read` (service tokens allowed), matching
`/api/admin/checkout-abuse`. The response includes the active mode, the full
threshold set, per-signal / per-dimension / per-level counts, and the raw
events (bounded to the newest 500).

Signals are also mirrored to the DB collection `download_burst_signals`
(`persistDownloadBurstSignal`, 30-day TTL on `expiresAt`) whenever a DB handle is
already open on the request, so an incident review survives a deploy.

## Recovery

**False positive (a real bulk exporter got held at `blocked`):**

```
POST /api/admin/download-bursts
{ "actor": "0xabc...", "clearEvents": true }
```

Scopes accepted: `actor`, `ip`, `materialId` (any combination). Omitting all
three clears every window. The next request from that subject starts at 1.

**Thresholds too aggressive in `enforce`:** flip this process back without a
redeploy:

```
POST /api/admin/download-bursts
{ "action": "setMode", "mode": "shadow" }
```

`mode: "off"` is the full kill switch. `setMode` is per process; in a
multi-instance deployment, unsetting `DOWNLOAD_BURST_TELEMETRY_MODE` (or
setting it to `shadow`) in the environment and redeploying is the durable
rollback. Both are safe in either direction: no state is persisted that
`off`/`shadow` would need to migrate.

**Sustained scrape:** set `enforce`, then optionally also lower
`actorBlocked`/`fanoutBlocked` for the duration. Blocked clients receive
`Retry-After` and a JSON body with `code`, `limit`, `resetAt`, `retryAfter` and
a `remedy` string the frontend can surface.

## Edge cases and how they are handled

- **Unauthenticated / anonymous**: no actor, so nothing is counted against
  `actor`; a missing/unknown IP (`unknown`) is not counted against `ip`
  either. No signal can be forged by stripping headers.
- **Shared egress (campus, carrier NAT, corporate proxy)**: the ip ceiling is
  2x the actor ceiling, and the `actor`/`fanout` signals carry the real
  attribution. Prefer `enforce` on `actor`-derived signals before `ip`.
- **Legitimate bulk export**: 120 actor attempts/min is 60 downloads/min, an
  order of magnitude above a human and above a normal export script; a 50-item
  export stays at 100 attempts.
- **Retry storms after a 429**: escalation is deduped per subject+direction+
  level for `escalationCooldownMs` (60s), so a 10-minute burst produces a
  handful of signals, not one per request. Retries *after* the window resets
  count from zero, so a client that honours `Retry-After` recovers cleanly.
- **Process restart**: windows are in-memory by design (same trade-off as
  `lib/checkout/checkoutAbuseControl` and `lib/api/rateLimit`'s in-memory
  slice). A restart resets counters but not the persisted signals, so history
  is not lost and no migration is required.
- **Unbounded memory**: each map is capped (5000 subjects / 5000 materials)
  with oldest-entry eviction, the event ring buffer holds 500, and window
  arrays are pruned on every read.
- **Sink or DB failure**: the sink call is wrapped, `persistDownloadBurstSignal`
  swallows insert errors and logs them. Telemetry can never fail a download.
- **Clock skew / `now` injection**: every entry point accepts an explicit
  `now`, which is what makes the tests deterministic.
- **Legacy clients that do not read the new response headers**: headers are
  additive; no existing field was changed or removed.
- **Proxy header spoofing**: the IP is resolved through the same
  `x-vercel-forwarded-for` to trusted-proxy `x-real-ip` to `x-forwarded-for`
  order as `lib/api/clientKey`, so a client cannot pick its own bucket by
  setting a header.

## Contracts preserved

- No change to `/api/download` or `/api/materials/download/[id]` request or
  response shapes. New behaviour is additive headers (`X-RateLimit-*`,
  `X-Download-Burst-*`) and, only in `enforce`, a 429.
- `withApiHardening` gains one optional option, `burstScope`. Existing callers
  are untouched; only `src/app/api/materials/download/[id]/route.js` opts in.
- No new required env vars. `DOWNLOAD_BURST_TELEMETRY_MODE` and
  `DOWNLOAD_BURST_HASH_SALT` are optional with safe defaults.
- No schema migration: the new collection is created on first insert.
- Existing audit events (`rate_limit_blocked`, `access_denied`,
  `capability_issued`) still fire exactly as before.

## Verification

```
npx -y tsx --test tests/backend/downloadBurstTelemetry.test.mjs     # 30 tests
npm run test:backend                                                # full suite
```

The suite covers normal, failure (denial streaks), retry (cooldown dedupe +
`Retry-After` recovery) and authorization paths, all three rollout modes, the
generic-limiter promotion, scoped/unscoped resets, persistence with a failing
DB, header helpers, and a check that no raw identifier reaches a signal.
