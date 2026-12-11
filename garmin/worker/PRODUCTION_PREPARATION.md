# Production preparation — disabled, no public endpoint

The production example is a planning artifact, not authorization to deploy or receive real data. Keep the working preview configuration intact. Do not overwrite the Pages dashboard configuration or move the existing custom domain.

## Preparation

After choosing an approved data location, create a new production D1 database and separate delivery and dead-letter queues. Apply schema.sql only to the newly created empty database. Record retention settings and verify the database and queue identities before any deploy. Use independent encryption keys stored as secrets. Keep the production config local and untracked; do not reuse preview resources or credentials.

Copy wrangler.production.example.jsonc to an ignored local file, replace the placeholder database ID, and dry-run. All review flags and push must remain false, auth mode unconfirmed, workers_dev and preview_urls false, and no public route. Do not deploy until the resource and processor review is complete.

## Activation sequence

1. Verify an authorized authentication-only diagnostic trial, including platform metadata and alternate ingress paths. Do not collect bodies or raw invocation logs. A client identifier alone is not authentication. No real trial until processor and ingress authorization are established.
2. Review event identity, ordering, consent/relink races, retention and downstream use. Synthetic receipt fencing does not establish provider event ordering.
3. Conduct an approved controlled preview test using only the supported subscriptions. Register endpoints only at this step, with explicit approval. Disable unsupported subscriptions.
4. Validate display, planning and AI independently. Do not activate all gates together.
5. Verify production-only Pages bindings, OAuth callback and privacy disclosures; plan the single registered callback cutover and rollback. Transfer the dedicated public hostname only after controlled preview acceptance and production readiness. Never bind production to preview storage.
6. Validate Release build, migration, physical devices and rollback before public rollout.

No live endpoint registration, real data processing, production merge, key transfer or public routing is authorized by this document.

## Bounded preview pilot

Network-only transport cannot become ready outside preview or without a single-account SHA-256 allowlist and a pilot expiration no more than 24 hours ahead. Configure `GARMIN_DEPLOYMENT_ENVIRONMENT=preview`, `GARMIN_PILOT_ACCOUNT_SHA256`, `GARMIN_PILOT_EXPIRES_AT` (Unix seconds), and `GARMIN_PILOT_STAGE` (controls, activities, wellness). Keep the digest in a secret, never source control. The consumer rechecks the scope before storage; do not replay dead letters automatically. Scope rejection is a non-success response; do not release unsupported subscriptions. Pause and drain the queue before reducing scope or expiration. All original review gates remain required. The pilot limits impact but does not establish authentication or legal approval. Same-zone Worker subrequests can bypass target WAF rules; review all same-zone callers and independently test ingress before accepting data. Do not use network-only mode for public production. 


## December 10 coordinated review gates

This source is not deployment authorization. Leave production disabled until partner, processor, ingress authentication, privacy/retention and physical validation gates are satisfied. Pages and Worker use isolated environments and credentials. Pages preview must have the same authorized pilot account digest, stage and expiry as the Worker. Never publish the digest or credentials.

Later approved production Pages configuration requires explicit review of GARMIN_DEPLOYMENT_ENVIRONMENT=production, GARMIN_PRODUCTION_OAUTH_REVIEWED, GARMIN_ACTIVITY_DISPLAY_REVIEWED, GARMIN_WELLNESS_DISPLAY_REVIEWED, and existing independent HRV/extended-history gates. Planning, AI, and model processing require distinct GARMIN_PLANNING_REVIEWED, GARMIN_AI_REVIEWED, and GARMIN_MODEL_PROCESSOR_REVIEWED attestations as well as client review flags and fresh athlete consent. Preview cannot grant these uses.

Configure the same approved GARMIN_RETENTION_DAYS and GARMIN_RETENTION_REVIEWED in Pages and Worker only after review (1–30 days). Cleanup, read-time filtering and consumer replay checks share the policy. Worker production additionally requires GARMIN_PRODUCTION_INGRESS_REVIEWED and GARMIN_QUEUE_RETENTION_REVIEWED. These flags do not configure actual queue/DLQ retention or D1 recovery policy: verify those separately. No live data or production deployment is needed for npm regression tests.

## Recovery gate (December 10)
Production OAuth and ingestion now require GARMIN_RECOVERY_REVIEWED=true independently in Pages and Worker. Missing is false; withdrawal remains available. This flag is an owner attestation, not an automated restore detector. Do not set it before reviewing RECOVERY_RUNBOOK.md and completing the isolated synthetic exercise. Configure reviewed retention days in Pages and Worker. The existing deployed disabled Worker config must be reconciled with this new flag before redeploy; never rerun provisioning or replace the generated resource IDs.
