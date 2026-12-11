# Single-account preview acceptance — pending owner review

This runbook is not an authorization to process real data. Public release remains disabled.

## Before opening delivery
- Confirm the existing credential incident is addressed (replace the OAuth client secret; verify that the old secret is invalidated). Never publish credentials.
- Review applicable Cloudflare processing terms, actual storage jurisdiction, and the processor disclosure. Confirm the preview notice is available to the consenting tester.
- Confirm actual delivery and dead-letter queue retention and D1 recovery period in the account. Cloudflare documents 24-hour queue retention and seven-day D1 recovery on Workers Free, but verify the account plan. References: https://developers.cloudflare.com/queues/platform/limits/ and https://developers.cloudflare.com/d1/reference/time-travel/ and https://www.cloudflare.com/cloudflare-customer-dpa/.
- Record the tester's affirmative consent, permitted categories, review decisions and expiration. No AI or adaptive recommendation use during this pilot.
- Preserve the existing Worker Route, disabled alternate URLs, existing database/queues and encrypted secrets. Ingress negative tests on December 9 passed the four tested paths; this is not cryptographic sender authentication.
- Verify the current Pages preview deployment includes the consent quarantine change. Refresh the local pilot expiration just before an authorized deployment. Do not mark review flags true merely to make healthcheck ready.

## Pilot execution
1. Enable the reviewed controls stage for the designated account only. Release the two control subscriptions; verify only permitted responses and no unexpected data records. Never request or display raw payloads or credentials.
2. Advance to activities only after control acceptance. Release Activities. Use a single newly recorded workout, or one explicitly authorized summary resend. Verify provider acceptance and aggregate database counts. Keep wellness categories on hold.
3. Stop the pilot before the expiration. Pause subscriptions, disable ingestion, and resolve any queued or dead-letter messages without replaying stale data. Remove imported pilot summaries and verify zero activity/wellness records. Revoke the test connection when no longer needed; confirm deletion and document recovery retention. Do not delete unrelated application data.
4. Wellness, production and Garmin-informed AI/planning have separate acceptance criteria. A successful HTTP 200 is not evidence that every normalized record was accepted.

No changes to production flags or production deployment are authorized by this document.
