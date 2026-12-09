# Cloudflare setup — EnduroStrength Garmin (GamaCoraggio LLC)

**Safe first stage: PREVIEW only. Do not merge the GitHub draft PR or turn on Garmin API push delivery yet.**

## December 8 update — isolated ingestion Worker

**The latest Pages push route is retired (HTTP 410).** Follow [worker/README.md](worker/README.md) for the new disabled Worker deployment and security/payload gates. Older instructions below are historical context; do not enable the retired Pages route or configure URL credentials. Keep the Pages ingestion flag unset/false, including immutable old previews. Existing OAuth and D1 bindings stay in place.

## Current Cloudflare Pages project

The existing website GitHub repository is `mmagriGH/gamacoraggio-site`, production branch is `main`, and the site is `https://gamacoraggio.com`. It is a framework-free static site without a build command. GitHub feature branch: `feature/endurostrength-2-garmin-backend` (draft PR #7).

Do **not** create or commit a new `wrangler.jsonc` yet: Cloudflare warns that it can become the entire source of truth for existing Pages settings, potentially overriding configuration made in the dashboard. Use the existing Cloudflare dashboard initially.

## Stage A — create D1 database for PREVIEW

1. Log into Cloudflare at https://dash.cloudflare.com/ (do not share credentials in screenshots or chat).
2. Open the account containing the `gamacoraggio.com` Pages project.
3. Navigate to **Workers & Pages**, then **D1 SQL database** (some accounts show **Storage & databases → D1**).
4. Select **Create database**. Name it `endurostrength-garmin-preview`. Choose a data location suitable for the expected users and applicable data obligations. Create it.
5. Open that database's **Console / SQL editor**. Copy and run the full SQL from `garmin/schema.sql` on this feature branch. Alternatively, with Wrangler authenticated locally, from the repo root:

   `npx wrangler d1 execute endurostrength-garmin-preview --remote --file=garmin/schema.sql`

6. In the SQL editor, verify the four tables exist with a query similar to:

   `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'garmin_%' ORDER BY name;`

   Expected: `garmin_activities`, `garmin_connections`, `garmin_health`, `garmin_oauth_flows`.

## Stage B — bind database to Pages PREVIEW environment

1. Navigate to **Workers & Pages → your existing GamaCoraggio Pages project → Settings → Bindings**.
2. Switch to **Preview** environment. Select **Add → D1 database**.
3. Set binding variable name **exactly** `GARMIN_DB` and choose `endurostrength-garmin-preview`.
4. Save. Cloudflare requires a **redeploy** for new bindings to take effect.
5. Under **Settings → Variables and Secrets → Preview**, add a plain environment variable `GARMIN_INTEGRATION_ENABLED` = `false` (no quotes in the dashboard). **Do not add the Garmin client secret during this first stage.**
6. Open the Pages **Deployments** tab and verify the feature branch has a successful **Preview** deployment. If preview deployments are off, enable previews for this feature branch only. Use its `*.pages.dev` preview URL.
7. Check the preview endpoint:

   `https://<preview-host>.pages.dev/endurostrength/api/garmin/healthcheck`

   The expected response after this feature branch redeploys is HTTP 503 with JSON `{"service":"endurostrength-garmin","status":"disabled","database":"ready"}`. This confirms both the D1 binding and four tables while the feature flag still protects the integration. `"database":"incomplete"` means a required table is missing; `"database":"unavailable"` suggests the D1 binding or SQL query failed. A 404 means the function did not deploy or routing is wrong.

## Stage B2 — single Garmin redirect URL / safe preview testing

The Garmin application Edit screen currently exposes **one** redirect URL input. Do not
attempt comma-separated URLs or change that field without planning the test cutover.
Garmin currently has `https://gamacoraggio.com/endurostrength/oauth/garmin/callback`.

For preview OAuth testing:
1. Use Cloudflare's **stable branch alias** shown in the latest preview deployment
   details (not a short random deployment hash). The alias must correspond to
   `feature/endurostrength-2-garmin-backend`.
2. When ready for a controlled test, temporarily change the Garmin application's
   single OAuth redirect to
   `https://<STABLE-BRANCH-ALIAS>.gamacoraggio-site.pages.dev/endurostrength/oauth/garmin/callback`.
   Only do this if Garmin permits the edit without revoking approvals, and record the
   original production URL for restoration.
3. In Cloudflare Pages -> Settings -> Variables and secrets -> **Preview**, add
   `GARMIN_REDIRECT_URI` (Text) with the **exact same URL** as Garmin. This is
   validated by the backend against HTTPS, expected callback path, and domain.
4. Redeploy the preview branch so the configured redirect takes effect. Keep
   `GARMIN_INTEGRATION_ENABLED=false` until the isolated integration tests and
   privacy requirements have passed. Turning it on is not needed for D1 healthcheck.
5. Use only test accounts under an approved Garmin integration. An OAuth test is not
   complete until authorization, single-use state, encrypted token storage,
   permission verification, token refresh and revocation have been tested.
6. Before production launch, restore Garmin's original production callback,
   remove the temporary Preview override, deploy the production callback function
   with production-only D1 and secrets, and confirm the production privacy notice.

If Garmin does not permit a redirect change, create a separate approved Garmin
test application with its own callback rather than mixing preview OAuth state
with production domain handlers. Never forward Garmin authorization codes through
an open redirect or copy OAuth tokens from the browser manually.

## STOP: Cloudflare Pages Preview real-time logs expose query-string secrets (verified December 2, 2026)

A **fake** webhook token, `?key=LOGGING_TEST_NOT_A_SECRET`, was visible
verbatim in `event.request.url` of Cloudflare Pages Preview real-time logs
for `pages-worker--19927993-preview`. That request correctly returned
HTTP 401. This proves the existing authentication guard rejects invalid
requests, **but does not make token-in-URL delivery safe for live use**.

**Blocked:** Do not configure the real `GARMIN_WEBHOOK_TOKEN` in a Garmin
notification URL, or enable Activity / Health push, until this is fixed and
verified. Nor is hiding application-level `console.log` calls sufficient:
the URL appears in Cloudflare's **automatic invocation metadata**.

Cloudflare Worker Script Settings documents
`observability.logs.redact_query_string`, which can remove query strings
from request URLs in logs and traces:
https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/
However, **do not assume this setting applies to a Pages-generated Preview
Worker**. Verify support for the specific Pages-generated Worker and that
the behavior persists after a redeployment. If Pages cannot enforce it,
move the webhook to a dedicated Worker with supported log redaction and
appropriate access controls; retain an unguessable authentication credential.

Security validation before resuming:
1. Configure and verify query-string redaction (including any additional
   Cloudflare logs, traces, Logpush, APM/integrations, and error monitoring)
   or move the push endpoint to a dedicated Worker with tested redaction.
2. Repeat the POST using only a synthetic `key=LOGGING_TEST_NOT_A_SECRET`;
   inspect the **raw** automatic request log and assert the fake token
   is absent, and that the response remains HTTP 401.
3. Redeploy and repeat; logging redaction must persist across deployments.
4. Review OAuth callback logs as well, because `code` and `state` arrive
   in URL query strings. Preserve minimum access/retention.
5. Only after documented security review, configure a **fresh**, random
   webhook secret directly in private settings and Garmin API Tools. Never
   share it in issues, chat, screenshots or shell history.
6. Test with owned Garmin data. Inspect D1 only using privacy-safe summaries.

This is a **release-blocking security finding**, not an automated test
failure. Existing unit tests (14/14) do not cover Cloudflare's logging layer.

## Stage B3 — verify first Garmin push before enabling data feeds

### Integration experience batch: explicit push safety gate

The push handler now additionally requires `GARMIN_PUSH_ENABLED=true` in the
target environment. Leave this unset or false until infrastructure-level
query-string redaction, authentication, and provider permission checks in the
STOP section are verified. OAuth can remain available for controlled development
without opening data ingestion. This gate is separate from GARMIN_INTEGRATION_ENABLED.

The first authenticated push processing log reports only aggregate counts:
accepted, unsupportedGroups, invalidEvents and unknownAccounts. A 401 indicates
authentication failure; a 503 after successful authentication can indicate the
delivery gate is closed; a 200 with zero accepted and nonzero diagnostic counts
points to payload shape or account association. Do not paste raw logs or URLs.
A 200 with accepted > 0 is not sufficient alone: confirm the authenticated
context receipt counters and the app display. Do not assume a push was sent
when no request is seen.

The OAuth callback now attempts a credential-free custom app URL on success,
with an Open EnduroStrength fallback link. Browser restrictions may block the
automatic attempt. The new iOS branch independently verifies account state
through its authenticated status/context endpoints; no success claim relies on
the custom URL. Verify physical-device handoff and callback log redaction.


The Garmin API Tools screenshot exposes individual HTTPS endpoint URLs and
`on hold` / `enabled` switches for Activity, Health and Common notifications.

For the initial controlled Preview test, subscribe only to `ACTIVITY – Activities`.
The push handler supports summary-list key `activities`. **Garmin may send
`summaryId` with no `activityId`**; the normalizer now accepts either.
Do not enable additional feeds while the handler is unverified.

Required gate:
1. Run `cd garmin && npm test` on this feature branch and confirm all tests pass.
2. Deploy the latest Garmin backend commit to the same stable Pages Preview alias.
3. Verify the Preview healthcheck and the existing OAuth connection.
4. Check Cloudflare request logging, API credentials, and the privacy notice. The
   current webhook authenticates a shared opaque `GARMIN_WEBHOOK_TOKEN`
   carried in a URL query parameter. This parameter must be treated as a
   secret; do not paste a real URL with it into tickets, logs, screenshots,
   or chat. Mitigate URL logging before collecting real data and rotate
   the token if it was exposed.
5. Only then configure the Activity push URL in Garmin API Tools,
   confirm **Preview** rather than production, enable **Activities** only,
   save, and submit one owned/consented test workout via a Garmin sync.
6. Observe D1 (without sharing user IDs or raw event data), the normalized
   response from the authenticated iOS context endpoint, and 48-hour
   activity minutes. A successful OAuth login alone does not validate push.
7. Add `HEALTH – Dailies` and `HEALTH – Sleeps` after comparing current
   Garmin v2.1 payload samples to our health normalizer and tests.
8. Implement and validate `COMMON – Deregistrations` and
   `COMMON – User Permissions Change` before deploying publicly:
   revoke permissions / remove data on withdrawal, without waiting for a
   user's app to open. Keep all other categories disabled unless needed.

Garmin Starter is push-only and does not include historical backfill. Avoid
Activity Details/Files until explicitly supported; the current handler does
not parse them. Do not activate all endpoints at once.

## Stage C — production preparations, later

Only after the preview test and a security review:

- Create a separate `endurostrength-garmin-production` D1 database and bind it to **Production** as `GARMIN_DB`. Apply the schema to **production** only when explicitly ready.
- Add the following as **encrypted Secrets** under Cloudflare Pages **Production** (never in GitHub/iOS/screenshots): `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET`, `GARMIN_ENCRYPTION_KEY_B64` (base64 of exactly 32 random bytes), and `GARMIN_WEBHOOK_TOKEN` (at least 40 cryptographically random URL-safe characters). Use a password manager, not chat, to transfer sensitive values. Never reuse preview data keys in production.
- Retain `GARMIN_INTEGRATION_ENABLED=false` until the official Garmin callback, push authentication, logging redaction, privacy disclosures, consent, revocation and retention checks pass. Do not enable preview with production credentials.
- The OAuth redirect registered in Garmin is `https://gamacoraggio.com/endurostrength/oauth/garmin/callback`. A `pages.dev` preview URL cannot exercise the real browser callback without an approved Garmin redirect change.
- Garmin's push URL cannot be enabled before the verified production domain and webhook security are active. **Do not put the webhook token URL in screenshots, support tickets, analytics, or logs.** The current secret-in-query approach requires special logging protections and a further security review.
- Audit Garmin's accepted push payload shape against the licensed Activity and Health API documentation. The existing code intentionally implements only conservative field mapping.
- Update the production privacy policy to clearly name Cloudflare and other actual processors, personal-data retention and accessible user deletion before collecting any user Garmin data. Garmin's developer agreement requires prior disclosure of technology vendors and consent.

## Safe defaults

No credentials are stored in repository files or in the iPhone application. Database, secrets and feature flag are injected as Cloudflare bindings. Garmin production OAuth and API push traffic remain disabled throughout Stages A and B.

## References
- Cloudflare Pages bindings: https://developers.cloudflare.com/pages/functions/bindings/
- Cloudflare Pages dashboard/config distinction: https://developers.cloudflare.com/pages/functions/wrangler-configuration/
- Cloudflare Pages Git preview: https://developers.cloudflare.com/pages/configuration/git-integration/
