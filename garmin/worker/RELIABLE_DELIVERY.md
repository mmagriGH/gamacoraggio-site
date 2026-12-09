# Reliable delivery preview — synthetic fixtures only

This revision adds a generic queued transport and keeps every delivery gate locked. The existing disabled Worker and Pages binding need not be redeployed until local tests pass. This document supersedes the previous synchronous transport deployment instructions. Do not use confidential specifications, actual source networks, provider credentials, athlete records or unredacted telemetry in this repository.

## Local acceptance

From the repository root, run `(cd garmin && npm test)`. Use Node 22.13+ as before. All new transport fixtures use documentation-only addresses and fictional credentials. Verify old tests as well as new tests. The iOS client continues to run in development-only mode; server-side guidance is disabled and the client ignores it even when an older server returns it.

After tests pass, regenerate the ignored local Wrangler file from the updated example and insert the existing preview D1 ID. The new entrypoint is transport.mjs. Check that all review flags and push remain false. A dry run needs no queue or secret. Do not deploy the previous local file (it still points to the old entrypoint).

## Transport preparation

A reviewed source-network mode can be configured using GARMIN_SOURCE_NETWORKS (comma-separated IPv4 CIDRs), GARMIN_SOURCE_CLIENT_HEADER and GARMIN_SOURCE_CLIENT_ID. Obtain the actual configuration in the authorized provider environment; do not commit it. Client identity is not a secret. Network filtering is not cryptographic authentication. Validate Cloudflare ingress and reject Worker-originated or spoofed forwarding metadata; verify an independent edge control using the actual source address and prevent alternate-route bypasses. The exact provider header on incoming push notifications remains to be verified. Bearer mode remains a separate candidate, not a claim of vendor support.

Configure a dedicated queue and a distinct dead-letter queue only after hosting and retention review. The following is an illustrative Wrangler configuration fragment, not an active binding:

    "queues": {
      "producers": [{"binding":"GARMIN_DELIVERY_QUEUE","queue":"endurostrength-preview-delivery"}],
      "consumers": [{
        "queue":"endurostrength-preview-delivery",
        "max_batch_size":1,
        "max_concurrency":1,
        "max_retries":5,
        "dead_letter_queue":"endurostrength-preview-delivery-failed"
      }]
    }

Use an independent 32-byte random base64url queue encryption key stored as GARMIN_QUEUE_KEY_B64 in Worker secrets. Never reuse an OAuth secret or database encryption key; never put the value into terminal output, URLs, source, or chat. Define key rotation and safe queue draining first. The initial 80 KiB body budget leaves space under the platform message limit after encryption. Large activity payloads and burst limits require separate validation before subscribing. The handler returns 200 only after the queue accepts the encrypted envelope; it does not synchronously write athlete records. Failed enqueue returns an error. The consumer retries on exceptions; encrypted dead-letter retention, monitoring, replay, deletion and ordering still need review. Acknowledged receipt does not establish successful processing. Verify both independently.

## Mandatory blockers before any real payload

- Verify all provider authorization requirements and ingress metadata at the edge. A self-reported header is not sufficient.
- Confirm hosting/vendor disclosures, endpoint authorization, permitted product use, user notices, attribution, and legal obligations with the applicable agreement.
- Review actual permission-event semantics, ordering, reauthorization, concurrent revocations and queued record deletion. Current consent processor remains conservative; it clears grants and removes imported records on a permission-change notice. Do not approve live processing until permission-specific withdrawal and replay/relink protection are implemented and tested.
- Complete refresh-token concurrency/rotation audit. Verify authoritative permission checks without prohibited polling.
- Review stable activity identity, multisport parents/children, partial daily updates, multiple sleep sessions, cross-source duplicates, additional metrics and provenance. Current schema and processor do not yet support all of these.
- Audit downstream data paths and privacy controls, including all coaching, derived records, logs, backups, analytics, and external services. Suppressing provider guidance is a defense-in-depth step, not a completed compliance audit.
- Validate size, retry, retention, monitoring and dead-letter handling with an isolated synthetic queue and database. Never inject fixtures into real user histories.
- Verify unauthorized denial, disabled healthcheck and no changes to existing OAuth or database rows after deployment.

Do not set GARMIN_PUSH_ENABLED or any of GARMIN_SECURITY_REVIEWED, GARMIN_PAYLOAD_REVIEWED, GARMIN_INGRESS_REVIEWED, GARMIN_COMPLIANCE_REVIEWED, GARMIN_PROCESSOR_REVIEWED to true for real traffic. Do not configure provider endpoints or change existing OAuth credentials. No production activation or schema migration is included in this revision.


## Receipt and consent hardening (supersedes earlier local test instructions)

The first local fixture verified receipt, storage, duplicate totals, deletion and dead-letter routing. This revision changes the queue envelope to version 2, containing an encrypted server receipt timestamp and payload. Never automatically replay version 1 or expired envelopes. The consumer retries them to the dead-letter destination rather than writing data. The existing deployed preview uses the previous version; leave it disabled. Use a fresh disposable local database and queues for the new regression pass, not the old fixture queue with an intentional failure in it.

Receipt-time fencing uses the existing connection updated_at field and rejects ties conservatively. A queue retry cannot overwrite a record with a newer receipt; a queued data message cannot write across a more recent connection/permission change. This is not provider-event ordering: an old notification arriving for the first time after reconnect can still look new, and a delayed control can conservatively revoke a newer grant. The field is second-resolution and may also advance on token refresh, so legitimate same-second events can be suppressed. Do not authorize real ingestion until the source-event identity/order and control semantics are independently reviewed.

The separately configured GARMIN_GRANULAR_CONSENT_ENABLED flag defaults to false. With it enabled in a synthetic environment, a validated notice can only remove already verified grants. Imported records are removed by category if any linked installation lacks that category. Missing/malformed notices clear all grants. It is not permission acquisition; reauthorization remains required for added grants. Keep the flag off on the deployed Worker until approved.

A withdrawal also invalidates outstanding authorization flows for linked installations. Explicit user disconnect clears grants and deletes imported records before requesting upstream revocation. If upstream revocation fails, encrypted credentials are retained only to retry revocation; the UI must show that provider revocation was not confirmed. The refresh path atomically claims a connection with access_expires_at=-1 and blocks other same-account refresh attempts during the claim. A failed/ambiguous upstream refresh must not automatically reuse the previous token. Same-installation reauthorization can replace the claimed row; the prior refresh result is fenced out. Interrupted claims may require authorized recovery and can block other installations; do not clear claims or reuse old refresh credentials manually. Remaining cross-install token-lifecycle and provider-side disconnect/relink races require review.

The Pages display boundary requires explicit activity and health scope mappings in its own environment, plus a ready delivery service and matching current grants across all linked installations. Missing settings or changed consent suppress records and delivery counts; no provider-derived recommendations are returned. Do not set provider-specific values in source control. Client data remains in the isolated provider screen; do not merge it into history, coaching, backups, analytics or external processing pending authorization and provenance audit.

## Dead-letter operations (disabled preview)

- Keep the live delivery gates false. No real records should be accepted. Confirm actual source and DLQ retention settings in the authorized dashboard, including any differences by plan and jurisdiction. Do not assume retention from successful local routing.
- Monitor aggregate queue depth, failure counts and age only. Do not log or export bodies, user IDs, keys or decrypted data.
- No automatic DLQ redrive. Legacy, expired, malformed and revoked-scope deliveries must not be restored. Reauthorize source data only through an approved flow; an old queue receipt is not new consent.
- Before live traffic, define how consent withdrawal affects queued/failed records, approved retention, deletion evidence, key rotation, alerting and incident escalation. Purging an entire shared queue is not a substitute for a per-user deletion policy.
- No cloud deployment, remote D1 schema migration, provider endpoint registration or key rotation is required for the new local unit-test pass. No schema changes in this revision.

Run (cd garmin && npm test) and retain results. Re-run the isolated Worker exercise after the automated pass using a fresh synthetic configuration and the updated source files. For the receipt-fence test, ensure the synthetic connection updated_at is strictly earlier than the message receipt (same-second ties intentionally deny). Do not deploy the local test configuration.
