# Operational safeguards for issues 1296, 1299, 1301, and 1305

- **Disputes:** evidence is validated before insertion; an optional `authorizeActor`
  callback fails closed before any write. Refund execution uses the existing
  lease claim, and a failed payment releases the claim for retry.
- **Backfills:** migration jobs run dry-run first, checkpoint each batch, and
  resume strictly after the last processed `_id`. A corrupt checkpoint resets
  to a safe full scan rather than applying a partial migration.
- **Async forms:** errors are announced with an assertive live region and expose
  an explicit retry action. Failed submissions clear `submitting` in `finally`.
- **Rate limits:** every decision records allowed/blocked counts and the last
  block time. `getRateLimitTelemetry(key)` exposes an abuse threshold without
  changing the response contract or leaking request data.
