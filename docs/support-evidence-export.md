# Privacy-safe support evidence export (#1276)

`GET /api/support/cases/export?id=<caseId>` exports one support case
(`support_cases`, see `src/lib/backend/supportTimeline.js`) as a privacy-safe
evidence bundle. Learners use it for disputes and chargebacks. Maintainers use
it to escalate to the storage or payments team without passing raw records
around.

Implementation: `src/lib/backend/supportEvidenceExport.js`, built on the
evidence bundle redactor in `src/lib/audit/evidenceBundle.js`
([audit-evidence-bundles.md](audit-evidence-bundles.md)).

## Configuration

| Variable | Required | Notes |
| --- | --- | --- |
| `SUPPORT_EVIDENCE_BUNDLE_KEY` | yes, for this route | Server-side secret of at least 32 characters. It keys the pseudonyms and payload digests. When it is missing or shorter, the route returns 503 `EVIDENCE_EXPORT_UNCONFIGURED`. |

Rotating the key changes every pseudonym, so bundles built with different keys
cannot be linked to each other. That is intended. Keep the old key if you need
to prove an old bundle against source rows later (`verifyEvidenceBundle` with
`bundleKey` + `sourceEvents`).

## Audiences

The session decides the audience. Request parameters never do.

| Caller | Audience | Contents |
| --- | --- | --- |
| Case owner | `user` | Only user-visible events, numbered `1..n`. No timeline hashes and no original sequence numbers, because gaps in either would show that private notes exist. |
| Admin (`role: admin`) | `maintainer` | Every event. Private note text is replaced by `[REDACTED:private-note]`. Each event keeps its `timelineHash` and `sequence`, and the export includes the case `revision` and `head`, so the bundle can be checked against the stored case. |
| Anyone else | — | 404 `NOT_FOUND`, the same answer as for a case that does not exist. |

In both views:

- actor ids become keyed pseudonyms (`pii:<16 hex>`), consistent within one
  bundle, so owner and maintainer stay distinguishable;
- emails, Stellar/EVM wallet addresses, JWTs, bearer tokens and Stellar secret
  seeds inside free text are masked;
- the bundle is hash-chained, and its `manifestHash` and `rootHash` can be
  verified without the key (`verifyEvidenceBundle(bundle)`).

## Responses

| Status | Code | Meaning / action |
| --- | --- | --- |
| 200 | — | `{ format: "eduvault.support-evidence.v1", audience, case, bundle }`, `Cache-Control: no-store`, sent as an attachment |
| 400 | `INVALID_INPUT` | Missing or malformed `id` |
| 401 | — | Not signed in |
| 404 | `NOT_FOUND` | Unknown case, or not yours |
| 409 | `TIMELINE_INTEGRITY_FAILURE` | The stored case failed hash-chain verification. It is **not** exported as evidence. Investigate the case record; do not "repair" it by rewriting events. |
| 429 / 503 | `EXPENSIVE_OPERATION_*` | Export capacity is busy (#1233). Retry after `Retry-After` seconds. |
| 500 | `EVIDENCE_EXPORT_FAILED` / `EVIDENCE_EXPORT_UNSAFE` | The bundle could not be built, or failed its own verification (hash chain or leak scan). Nothing is returned. |
| 503 | `EVIDENCE_EXPORT_UNCONFIGURED` / `SUPPORT_UNAVAILABLE` | Key not configured, or the database is still failing after retries. Retry later. |

## Failure handling and retries

- Loading the case retries transient database errors up to twice with
  exponential backoff (25 ms, 50 ms). Authorization and integrity failures
  are never retried.
- The export is deterministic for the same key and timestamp, so a client
  retry gets an equivalent bundle. Only `manifest.createdAt` differs between
  requests.
- After the bundle is built it is verified again (hash chain plus a scan for
  secret and PII shapes). If verification fails, the request fails rather than
  returning a partly redacted document.

## Edge cases

- **Resolved cases** can still be exported. Exporting does not change the
  case.
- **Private evidence events** (`type: evidence`, `visibility: private`) are
  treated like private notes: the maintainer view keeps the event and redacts
  its text, and the user view leaves it out.
- **Very long cases**: the bundle builder refuses more than 5 000 events
  (`TOO_MANY_EVENTS`, surfaced as 500 `EVIDENCE_EXPORT_FAILED`). Support cases
  are far below this; the limit guards against a corrupted record.
- **Free text outside known shapes** (a street address, a name typed in prose)
  cannot be detected reliably. It stays in user-visible text, which is the text
  the learner wrote or was shown. Maintainers should not paste personal data
  into user-visible events.

## Rollback

Exports are built on demand and never stored, so there is no data to migrate
or clean up. To disable the feature immediately, unset
`SUPPORT_EVIDENCE_BUNDLE_KEY` (the route answers 503) or remove
`src/app/api/support/cases/export/route.js`. `GET/POST /api/support/cases` is
unchanged.

## Tests

- `tests/backend/support-evidence-export.test.mjs`: both audiences, private
  note handling, pseudonymization and masking, determinism, 404 scoping,
  tamper detection, key validation, retry with backoff, and the outage path.
- `src/app/api/__tests__/expensiveExportBackpressure.route.test.js`: route
  status codes, headers, 401/404/503, and backpressure.
