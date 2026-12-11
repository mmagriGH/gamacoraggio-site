# Secure Garmin ingestion — preview only

**Latest update:** read [Reliable delivery preview](RELIABLE_DELIVERY.md) first. The current deployment template uses a queued transport and additional locked gates. The earlier synchronous setup below is historical; regenerate the ignored local config from the latest template after tests pass. Do not activate live ingestion.

This Worker is separate from the existing Pages OAuth and context API. It uses the same schema, without migrating or deleting the preview database. Do not merge either draft PR or enable live data delivery yet.

## 1. Test locally (Node 22.13 or newer)

From the website repository root:

    node --version
    (cd garmin && npm test)

The tests use an in-memory SQLite database initialized with the existing D1 schema; no Cloudflare binding, secrets, Garmin account, or network access is required. They cover denied requests, disabled gates, bounded payloads, account and permission checks, upserts, daily/sleep records, consent event handling, and readiness. Test fixtures are invented for this repository; they are not a claim about Garmin's licensed notification format.

## 2. Deploy a disabled preview Worker only

From the website repository root:

    cp garmin/worker/wrangler.preview.example.jsonc garmin/worker/wrangler.preview.local.jsonc

Edit the local copy: replace the all-zero database_id with the existing **preview** D1 ID from Cloudflare (never use the production DB). The local file is ignored by Git. Leave all four settings unchanged: push=false, security_reviewed=false, payload_reviewed=false, auth_mode=unconfirmed. No secret is needed for this disabled deployment.

    npx wrangler deploy --config garmin/worker/wrangler.preview.local.jsonc --dry-run
    npx wrangler deploy --config garmin/worker/wrangler.preview.local.jsonc

Copy the resulting workers.dev URL from Wrangler. GET /healthcheck must return {"service":"garmin-ingestion","state":"disabled"}. A POST to /endurostrength/api/garmin/push without a valid Authorization header must return 401. Never place a real secret in the URL. The retired Pages push route now returns 410 on the latest revision. Keep GARMIN_PUSH_ENABLED unset/false on every existing Pages deployment. Historical immutable preview URLs may still run old code.

## 3. Optional Pages status binding

Cloudflare Pages project gamacoraggio-site -> Settings -> Preview -> Bindings -> Add -> Service binding. If available, set variable GARMIN_INGESTION to the new preview Worker. Redeploy the Pages feature branch to apply the binding. If the dashboard does not offer this capability, leave it unbound; the app reports delivery setup pending. The service binding healthcheck reports configuration readiness, not actual Garmin delivery or D1 integrity. No iOS URL changes needed. Existing OAuth connection, redirect, encrypted tokens and D1 bindings remain unchanged.

## 4. Authentication and security gate (STOP)

The Bearer header adapter is only a candidate; Garmin has not confirmed that it can supply the header. The Worker intentionally rejects all query-string credentials. Do not set a live credential or enable Garmin subscriptions until Garmin confirms the supported method. If Garmin requires a different method, implement and independently validate it before proceeding. Never weaken authentication to get a green test.

Cloudflare observability is disabled in the sample config, including persisted logs and traces, but this does not prove raw live-tail or other infrastructure telemetry is redacted. Use only synthetic markers in a controlled test of headers and query strings. Verify raw live logs, persistent logs, Logpush, tracing, any APM and other sinks, access controls and retention, including after redeploy. Do not paste logs with real identifiers. Review existing Pages OAuth callback logs separately. If URL secrets are unavoidable, stop and design/test the supported redaction architecture with Garmin and Cloudflare. Merely moving to Workers is not a fix.

## 5. Payload and consent gate (STOP)

Before accepting real records, privately verify Garmin's actual notification envelope keys and fields, account ID and stored permission response structure, deregistration/permission-change semantics, delivery retries, ordering, signature/header behavior and consent requirements. Worker fixture keys (activities, dailies, sleeps, deregistrations, userPermissionsChange) and array-of-string permission matching are provisional. Unknown shapes fail closed. The worker requires exact, independently verified activity and health permission strings. Do not guess these values or publish restricted specifications in GitHub.

The candidate permission-change behavior is intentionally conservative: clear local grants and delete imported data for that Garmin user, then require permission verification before imports resume. Deregistration deletes all local links and imported data for that Garmin user. These are not live until the payload review gate passes. Verify replay/order and concurrent OAuth relinking/revocation before activation. Data writes recheck current stored permission snapshots in SQL; this is not a full event-order or consent-epoch protocol.

Do not change any of GARMIN_AUTH_MODE, GARMIN_SECURITY_REVIEWED, GARMIN_PAYLOAD_REVIEWED or GARMIN_PUSH_ENABLED from the disabled defaults until the corresponding gates have been reviewed. Do not run the Data Generator against a live user/account until synthetic test isolation and supported delivery are validated. If real credential exposure occurred, rotate through the approved private settings flow. Restrict rate/size at the ingress boundary and review provider retry handling.

## 6. End-to-end acceptance (not yet executed)

- Confirm local tests and disabled Worker deployment. Verify no data writes.
- Validate provider authentication and actual permitted payloads in an isolated test environment.
- Configure only approved endpoints; start with Activity, deregistration and permissions change. Add daily and sleep only after confirming their formats.
- Test duplicate pushes, unknown accounts, invalid credentials, consent withdrawal, permission changes and real account delivery. Test two distinct consented users for partner verification. Do not infer success from OAuth or a 200 healthcheck.
- Confirm only aggregate D1 counts in diagnostic output. The app must distinguish disabled, setup pending, unavailable, ready/waiting and received. Existing Release gate and coaching restrictions stay unchanged.
- Cross-source merging with Apple Health/native activity, HRV, advanced metrics, additional health schemas, historical backfill, structured workout export, rate limiting policy and production launch remain separate acceptance work. Do not silently add unsupported payload fields or use them for coaching.

The current batch is code and synthetic test preparation, not production approval. No authenticated Cloudflare actions or provider configuration were performed by this change.
